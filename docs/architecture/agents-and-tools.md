# Agents & Tools

The router picks the domains a question is about. Two paths then run the tools:

- **Capability pipeline** (most questions): the 10 capability domains run their domain tools directly and in parallel. No agent LLM is involved. See [High-Level Design](./high-level-design.md#capability-pipeline).
- **Integration agents** (`readIntegrations` in `backend/src/agent/integrationReader.js`): plans whose domains are all among `jira`, `github`, `notion`, `calendar` and `slack`. These need an LLM to choose the tool's arguments (an issue key, a status, a search term). Each planned system's own agent is asked directly, with one model call per system.

Both paths end in the [summary agent](./adrs.md) (ADR-011), which writes the one answer the user sees.

There is no supervisor agent. The router already chooses the systems, so a second model that only passed the question on cost two extra model calls (ADR-012).

Two kinds of question do not go to the router:

- **Follow-ups** ("which of those are overdue?"): the agents search only the records of the last answer, and code writes the reply (`backend/src/agent/followUp.js`, ADR-016).
- **Questions in several steps** ("find the blocked tickets, then check whether their pull requests are stuck"): one model call makes the plan, then code asks the agents in that order and carries the ticket keys (`backend/src/agent/steps.js`, ADR-018).

---

## 🏗️ Agent Diagram

```mermaid
flowchart TD
    Question["💬 Question"] --> Router["🧭 Router<br/>(rules, then one model call)"]
    Question -->|"about the last answer"| FollowUp["↩️ Same records again"] --> Integration
    Question -->|"one system needs another's result"| Steps["🪜 Steps, in order"] --> Integration
    Router -->|"capability domains"| Pipeline["⚙️ Capability pipeline<br/>10 domain tools, in parallel"]
    Router -->|"integration-only domains"| Integration

    subgraph Integration ["🔌 5 read-only integration agents (ADR-012)"]
        direction LR
        Jira["jira_agent<br/>(jira_read)"]
        GitHub["github_agent<br/>(github_read)"]
        Notion["notion_agent<br/>(notion_read)"]
        Calendar["calendar_agent<br/>(calendar_read)"]
        Slack["slack_agent<br/>(slack_read)"]
    end

    Pipeline --> Check["Tool policy and figure check"]
    Integration -->|"raw tool outputs"| Check
    Check --> Summary["✍️ Summary agent"]
```

---

## 🧭 Router

`backend/src/agent/llmRouter.js` answers in this order:

1. **Rules without a model**: greetings, code and arithmetic go to a direct answer. Questions about how the current sprint is going (progress, dates, finished tickets) go to Jira's sprint report.
2. **One planner call**: the model returns only the domains and its confidence. Code works out from the domains whether tools and document search are needed.
3. **Keyword rules** when the model is unavailable or its answer stays invalid.

---

## 🎯 One Tool per Agent (ADR-002)

Small local models lose tool-calling accuracy as the number of tools grows, so every integration agent has exactly one tool, `<integration>_read`. The fields the call fills pick one of that integration's read tools (`backend/src/agent/integrationAgents.js`). There is no `action` field: Qwen3 called action names such as `search_issues` as tools of their own, and Ollama drops calls to tools it was not given.

| Agent | Tool | Field filled → read (first match wins) |
| :--- | :--- | :--- |
| `jira_agent` | `jira_read` | `issue_key` → `jira_get_issue`; `sprint_id` → `jira_get_sprint_report`; search fields → `jira_search`, which counts every match in code and lists at most 50 (ADR-016) |
| `github_agent` | `github_read` | `issue_number` → `issue_read`; search fields → `search_issues`, or `get_dora_events` for releases and deployments; none → `get_pull_requests` (open ones) |
| `notion_agent` | `notion_read` | `page_id` → `notion_get_page`; `database_id` → `notion_query_database`; search fields → `notion_search`, or `notion_list_tasks` for open tasks |
| `calendar_agent` | `calendar_read` | `eventId` → `get_event_details`; otherwise `get_calendar_events` for the chosen period |
| `slack_agent` | `slack_read` | text, channel or days → `slack_search_messages`; none → `slack_list_channels` |

The search fields are fixed choices (`backend/src/agent/integrationOptions.js`), and code builds the query from them. The reads are an explicit allowlist: write tools such as `slack_post_message` and `create_calendar_event` are never given to a chat agent. Writes go through human approval in Temporal.

---

## 🛡️ Tool Policy

`checkToolPolicy` (`backend/src/pipeline/toolPolicy.js`) compares the tools that ran with the planned domains. When no system was read, the answer is a neutral "could not gather tool-backed evidence". When one of several could not be read, the answer names it and uses the others.

---

## 📎 Evidence

Each `<integration>_read` call records its raw output for the current request (`AsyncLocalStorage`), and `readIntegrations` returns these in `toolOutputs`. The figure check and the summary agent use them as evidence: a figure in the answer that no tool returned is flagged, and the summary agent falls back to the draft rather than repeat it.

---

## 🔎 Risk Investigator (ADR-017)

`backend/src/agent/riskInvestigator.js` is the one agent that decides its next read itself. Chat does not use it: the [risk review](../autonomous-jobs/autonomous-audit-engine.md#risk-review) calls it for each new risk. It has one read-only tool, reads at most 3 more records and gets the one playbook that fits the risk. Code checks that the cause names records that were read.

The same loop runs the playbooks that are not about a risk (`pickPoints`). Code reads and sorts the records, the model picks at most 5 points, and code drops each point whose figures its record does not carry.

| Playbook | Asked from | Records it picks from |
| :--- | :--- | :--- |
| `one_on_one` | "Prepare brief" on a person's page | Up to 12 open tickets, pull requests and action items, the urgent ones first, and up to 5 finished ones |
| `jira_space` | "Check Jira" in the Action Hub | The 12 open tickets with the most urgent problems. Code counted the problems over all of them ([rules](../frontend/action-hub.md#space-health)) |
| `notion_section` | "Check" on a Notion page in the Action Hub | The 12 tasks and pages with the most urgent problems, out of the section code read page by page |

The 1-on-1 brief describes work and never the person. The playbook says so and the evaluation checks it, but code cannot prove the tone of a sentence. Finished work counts from the last 1-on-1, or from 14 days ago when none is known.
