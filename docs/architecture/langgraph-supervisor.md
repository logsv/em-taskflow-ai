# Agents & Tools

The router picks the domains a question is about. Two paths then run the tools:

- **Capability pipeline** (most questions): the 10 capability domains run their domain tools directly and in parallel. No agent LLM is involved. See [High-Level Design](./high-level-design.md#capability-pipeline).
- **Integration agents** (`readIntegrations` in `backend/src/agent/integrationReader.js`): plans whose domains are all among `jira`, `github`, `notion`, `calendar` and `slack`. These need an LLM to choose the tool's arguments (an issue key, a status, a search term). Each planned system's own agent is asked directly, with one model call per system.

Both paths end in the [summary agent](./adrs.md) (ADR-011), which writes the one answer the user sees.

There is no supervisor agent. The router already chooses the systems, so a second model that only passed the question on cost two extra model calls (ADR-012).

---

## 🏗️ Agent Diagram

```mermaid
flowchart TD
    Router["🧭 Router<br/>(rules, then one model call)"] -->|"capability domains"| Pipeline["⚙️ Capability pipeline<br/>10 domain tools, in parallel"]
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
| :---

## 🛡️ Tool Policy

`checkToolPolicy` (`backend/src/pipeline/toolPolicy.js`) compares the tools that ran with the planned domains. When no system was read, the answer is a neutral "could not gather tool-backed evidence". When one of several could not be read, the answer names it and uses the others.

---

## 📎 Evidence

Each `<integration>_read` call records its raw output for the current request (`AsyncLocalStorage`), and `readIntegrations` returns these in `toolOutputs`. The figure check and the summary agent use them as evidence: a figure in the answer that no tool returned is flagged, and the summary agent falls back to the draft rather than repeat it.
