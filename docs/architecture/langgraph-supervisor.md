# LangGraph Supervisor & Agents

EM TaskFlow AI has three ways of running agent tools:

- **Capability pipeline** (most questions): the planner's capability domains run their domain tools directly and in parallel. No agent LLM is involved. See [High-Level Design](./high-level-design.md#capability-pipeline).
- **Direct integration agents** (`readIntegrations` in `backend/src/agent/graph.js`): used for **integration-only** plans, whose domains are all among `jira`, `github`, `notion`, `calendar` and `slack`. These need an LLM to choose the tool's arguments (an issue key, a status, a search term). The router already chose the systems, so each one's own agent is asked directly, with one model call per system.
- **LangGraph supervisor** (`executeAgentQuery` in the same file, `@langchain/langgraph-supervisor`): used only when a plan needs tools but names no domain. It adds two model calls: one to choose the agent and one to finish.

All paths end in the [summary agent](./adrs.md) (ADR-011), which writes the one answer the user sees.

---

## 🏗️ Agent Diagram

```mermaid
flowchart TD
    Plan["Routing plan"] -->|"integration-only domains"| Integration
    Plan -.->|"needs tools, names no domain"| Supervisor["👑 Supervisor LLM<br/>pre/post-model policy hooks"]

    subgraph Integration ["🔌 5 read-only integration workers (ADR-012)"]
        direction LR
        Jira["jira_agent<br/>(jira_read)"]
        GitHub["github_agent<br/>(github_read)"]
        Notion["notion_agent<br/>(notion_read)"]
        Calendar["calendar_agent<br/>(calendar_read)"]
        Slack["slack_agent<br/>(slack_read)"]
    end

    subgraph Domain ["🤖 10 domain agents (one tool each)"]
        direction LR
        D["dora · delivery · sbi · people · sprint<br/>retro · roadmap · okr · sop · critic"]
    end

    Supervisor -.->|"transfer_to_*_agent"| Integration
    Supervisor -.->|"only if the plan names the domain"| Domain
    Integration -->|"last message + raw tool outputs"| Evidence["toolOutputs<br/>(figure check, summary agent)"]
    Evidence --> Summary["✍️ Summary agent"]
```

---

## 🎯 One Tool per Agent (ADR-002)

Small local models lose tool-calling accuracy as the number of tools grows. Every worker therefore has exactly one tool:

- **Domain agents** have their domain tool, such as `calculate_dora_metrics`.
- **Integration agents** have `<integration>_read`. The fields the call fills pick one of that integration's read tools, and the call goes to the existing MCP tool unchanged (`backend/src/agent/integrationAgents.js`). There is no `action` field: Qwen3 called action names such as `search_issues` as tools of their own, and Ollama drops calls to tools it was not given.

| Worker | Tool | Field filled → read (first match wins) |
| :--- | :--- | :--- |
| `jira_agent` | `jira_read` | `issue_key` → `jira_get_issue`; `sprint_id` → `jira_get_sprint_report`; search fields → `jira_search`, which counts every match in code and returns at most 50 (ADR-016) |
| `github_agent` | `github_read` | `query` → `search_issues`; `issue_number` → `issue_read`; `time_window` → `get_dora_events`; none → `get_pull_requests` (open; `state` hidden: for "open issues" the model filled `state: open`) |
| `notion_agent` | `notion_read` | `query` → `notion_search`; `page_id` → `notion_get_page`; `database_id` → `notion_query_database` |
| `calendar_agent` | `calendar_read` | `eventId` → `get_event_details`; none → `get_calendar_events` (`user` hidden: it overrides `calendarId`, and the model filled it with names from the chat) |
| `slack_agent` | `slack_read` | `query` → `slack_search_messages`; none → `slack_list_channels` |

The tool description names fields, never tool names, so the model has no other tool name to call. The reads are an explicit allowlist. Write tools (`slack_post_message`, `create_calendar_event`) are never given to a chat worker; writes go through Temporal human approval. Values that identify a record (a Jira issue key, a Notion page ID) must come from the question: a call that fills none of an integration's fields and has no default read returns `INVALID_INPUT` instead of using a default.

---

## 🛡️ Policy Hooks

The two hooks apply to the supervisor only. The policy check applies to every integration answer.

- **Pre-model hook** (`supervisorPreModelHook`): tells the supervisor which domains the plan allows and, once a worker has returned evidence, to stop delegating and answer from it.
- **Post-model hook** (`supervisorPostModelHook`): blocks a handoff to a domain outside the plan and stops repeated handoffs after a worker has run.
- **Policy check** (`agentService.validatePolicy`): after the run, the tools used must cover the planned domains and nothing else. `transfer_to_jira_agent` and `jira_read` count as the `jira` domain. Otherwise the answer is a neutral "could not gather tool-backed evidence".

---

## 📎 Evidence

The supervisor keeps only each worker's last message (`outputMode: "last_message"`), so a worker's raw tool output never reaches the supervisor's messages. Each `<integration>_read` call therefore also records its output for the current request (`AsyncLocalStorage`), and `readIntegrations` and `executeAgentQuery` return these in `toolOutputs`. The figure check and the summary agent use them as evidence: a figure in the answer that no tool returned is flagged, and the summary agent falls back to the draft rather than repeat it.
