# 🛠️ Standalone Admin Portal (`/admin`)

The **Standalone Operator Admin Portal** provides system administrators and engineering leaders with centralized controls over system diagnostics, team directory syncs, runtime settings, evaluation suites, and vector storage.

---

## 🏗️ Operator Shell Architecture (`AdminShell.jsx`)

The Admin Portal features a decluttered shell with:
- **`● System Healthy` Status Pill**: Replaces bloated KPI bars with a compact status indicator in the top-right header.
- **Slide-out System Diagnostics Drawer (`SystemStatusDrawer.jsx`)**: Real-time connectivity and health monitoring across all 10 domain micro-agents, Ollama SLM host, PostgreSQL (port 5432), Langfuse DB (port 5433), and Temporal orchestrator.

---

## Tabs

Everyday settings come first.

| Tab | Address | What it is for |
|---|---|---|
| **Connections** | `/admin?tab=settings` (default) | Connect and test Jira, GitHub, Notion, Google Calendar and Slack. Choose the local Ollama model. Saved tokens show as `******`. |
| **People** | `/admin?tab=team` | Your team, with the work email and GitHub username that link each person to their work. |
| **Documents** | `/admin?tab=storage` | Add, view and delete the documents that chat searches, or add the sample handbook. |
| **Overview** | `/admin?tab=overview` | DORA figures and checks. |
| **Operations** | `/admin?tab=services` | Links to the local tools (Langfuse, Temporal, Adminer, API explorer), GitHub sync and database status. |

Old links to `?tab=models` and `?tab=tools` open Connections.
