# EM TaskFlow AI: Backend

Node.js 22 (ES modules) and Express. It serves the API on port 4000, plans each question, reads your tools and runs the background jobs. All model calls go to a local Ollama; the default model is set in [`src/llm/models.js`](src/llm/models.js).

## How a question is answered

```
POST /api/v1/chat
  1. Caches              in-memory exact match, then Redis semantic match
  2. Rules, no model     greetings, code, arithmetic, attachments, sprint status
  3. Planner             one model call returns the domains and its confidence
  4. One path runs       documents      → Python AI service (REST, port 8000)
                         domains        → 10 domain tools in parallel, no model
                         integrations   → one read-only agent per system
  5. Summary agent       writes one answer; code checks every figure against the evidence
```

Details: [High-level design](../docs/architecture/high-level-design.md), [Agents and tools](../docs/architecture/agents-and-tools.md), [decisions (ADRs)](../docs/architecture/adrs.md).

## Background work

`npm run worker` runs the Temporal worker: an audit every 4 hours, the risk review that follows it, team sync and cache clearing. A risk review drafts Slack messages and waits for a person to approve each one. See [Autonomous audit engine](../docs/autonomous-jobs/autonomous-audit-engine.md) and [Approvals](../docs/autonomous-jobs/durable-hitl-workflows.md).

## Data

| Store | What it holds |
| :--- | :--- |
| PostgreSQL `taskflow_backend` | App state: settings, sessions, team, action items, audits, risks and encrypted OAuth tokens |
| Redis | Answer caches, and copies of live results for at most 5 minutes (ADR-010, ADR-016) |
| Langfuse Cloud (optional) | Traces |

Document chunks and vectors are in `taskflow_ai`, which belongs to the Python AI service.

## Settings

Set these in `backend/.env`. [`.env.example`](.env.example) and [`src/config.js`](src/config.js) list the others. Integration keys can also be entered in Admin → Settings.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `AUTH_TOKEN` | none | Sign-in token, at least 24 characters. Required in production. |
| `CREDENTIALS_ENC_KEY` | none | Encrypts stored OAuth tokens, at least 32 characters. Required in production. |
| `DATABASE_URL` | `postgresql://taskflow:taskflow@localhost:5432/taskflow_backend` | App database |
| `REDIS_URL` | tries `redis:6379`, then `localhost` | Redis |
| `TEMPORAL_HOST` | `temporal:7233` for the worker | Temporal server |
| `PYTHON_AI_SERVICE_URL` | `http://localhost:8000` | Python AI service |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | none | Turn on traces |

## API

Swagger is at <http://localhost:4000/api/v1/docs>, and the endpoints are listed in the [REST API reference](../docs/api-reference/rest-api.md). Old `/api/*` paths still work as aliases of `/api/v1/*`.

## Develop and test

```bash
npm install
npm start                # API on port 4000
npm run worker           # background jobs, in a second terminal
npm run lint
npm test                 # set TEST_DATABASE_URL to include the Postgres specs
npx jasmine --config=jasmine.json test/services/agentService.spec.js   # one file
npm run evaluate         # golden dataset, needs Ollama
npm run eval:risks       # risk investigator, needs Ollama
```

The folder layout and the coding rules are in [AGENTS.md](AGENTS.md).
