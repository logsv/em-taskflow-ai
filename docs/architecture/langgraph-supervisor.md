# LangGraph Supervisor & Agents

EM TaskFlow AI has two ways of running agent tools:

- **Capability pipeline** (most questions): the planner's capability domains run their domain tools directly and in parallel. No agent LLM is involved. See [High-Level Design](./high-level-design.md#capability-pipeline).
- **LangGraph supervisor** (`backend/src/agent/graph.js`, `@langchain/langgraph-supervisor`): used only for **integration-only** plans, whose domains are all among `jira`, `github`, `notion`, `calendar` and `slack`. These need an LLM to choose the tool and its arguments (a JQL query, an issue key, a search term).

Both paths end in the [summary agent](./adrs.md) (ADR-011), which writes the one answer the user sees.

---

## 🏗️ Supervisor Diagram

```mermaid
flowchart TD
    Plan["Routing plan<br/>(integration-only domains)"] --> Supervisor["👑 Supervisor LLM<br/>pre/post-model policy hooks"]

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

    Supervisor -->|"transfer_to_*_agent"| Integration
    Supervisor -.->|"only if the plan names the domain"| Domain
    Integration -->|"last message + raw tool outputs"| Evidence["toolOutputs<br/>(figure check, summary agent)"]
    Evidence --> Summary["✍️ Summary agent"]
```

---

## 🎯 One Tool per Agent (ADR-002)

Small local models lose tool-calling accuracy as the number of tools grows. Every worker therefore has exactly one tool:

- **Domain agents** have their domain tool, such as `calculate_dora_metrics`.
- **Integration agents** have `<integration>_read`. Its `action` field picks one of that integration's read tools, and the call goes to the existing MCP tool unchanged (`backend/src/agent/integrationAgents.js`).

| Worker | Tool | Actions |
| :--- | :--- | :--- |
| `jira_agent` | `jira_read` | `jira_search`, `jira_get_issue`, `jira_get_sprint_report` |
| `github_agent` | `github_read` | `search_issues`, `issue_read`, `get_pull_requests`, `get_dora_events` |
| `notion_agent` | `notion_read` | `notion_search`, `notion_get_page`, `notion_query_database` |
| `calendar_agent` | `calendar_read` | `get_calendar_events`, `get_event_details` |
| `slack_agent` | `slack_read` | `slack_search_messages`, `slack_list_channels` |

The actions are an explicit allowlist. Write tools (`slack_post_message`, `create_calendar_event`) are never given to a chat worker; writes go through Temporal human approval. Values that identify a record (a Jira issue key, a Notion search query) must come from the question: if one is missing the tool returns `INVALID_INPUT` instead of using a default.

---

## 🛡️ Policy Hooks

- **Pre-model hook** (`supervisorPreModelHook`): tells the supervisor which domains the plan allows and, once a worker has returned evidence, to stop delegating and answer from it.
- **Post-model hook** (`supervisorPostModelHook`): blocks a handoff to a domain outside the plan and stops repeated handoffs after a worker has run.
- **Policy check** (`agentService.validatePolicy`): after the run, the tools used must cover the planned domains and nothing else. `transfer_to_jira_agent` and `jira_read` count as the `jira` domain. Otherwise the answer is a neutral "could not gather tool-backed evidence".

---

## 📎 Evidence

The supervisor keeps only each worker's last message (`outputMode: "last_message"`), so a worker's raw tool output never reaches the supervisor's messages. Each `<integration>_read` call therefore also records its output for the current request (`AsyncLocalStorage`), and `executeAgentQuery` returns these in `toolOutputs`. The figure check and the summary agent use them as evidence: a figure in the answer that no tool returned is flagged, and the summary agent falls back to the draft rather than repeat it.
