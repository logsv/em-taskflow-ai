# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**EM TaskFlow AI** is a full-stack, local-first enterprise productivity platform powered by **100% Local LLM Inference (Ollama)**, Hybrid RAG (HyDE + RRF + HNSW), Model Context Protocol (MCP) integrations (Jira OAuth 2.0 PKCE, Notion REST API, GitHub PAT/OAuth, Slack Web API, Google Calendar), a LangGraph Multi-Agent Supervisor, and isolated PostgreSQL databases.

## Architecture

This is a polyglot microservices system:

- **Backend**: Node.js 20+ with ES Modules (`"type": "module"`), Express, `@langchain/langgraph-supervisor`, and pg driver.
- **Frontend**: React 18 SPA built with Vite, `@assistant-ui/react`, space-dark glassmorphism design system, and Standalone Admin Portal (`/admin`).
- **Python AI Service**: Python 3.12 microservice (REST on port 8000; the unused gRPC server was removed) for parent-child chunking, reranking, and `taskflow_ai` vector operations.
- **Vector & Relational Storage**: PostgreSQL 16 (`pgvector/pgvector:pg16`) with per-service database isolation (`taskflow_backend`, `taskflow_ai`, `temporal`).
- **Semantic Caching**: Redis 7 Alpine (`em-taskflow-redis:6379`) with vector similarity caching (0.95 cosine threshold, 1h TTL).
- **Telemetry & Tracing**: Self-hosted Langfuse (port 3001, `--profile observability`) backed by `langfuse_db` on port 5433; Prometheus text at `/api/v1/metrics`; optional OpenTelemetry.
- **Durable Orchestration**: Temporal Workflows on port 7233 (UI on port 8233).

### Key Services & Modules

- **Agent Service (`backend/src/services/agentService.js`)**: Fast-path classifier → LLM planner (`agent/llmRouter.js`, via `llm/gateway.js`) → capability pipeline. The LangGraph supervisor (`agent/graph.js`) only runs for integration-only plans (jira/github/notion/calendar/slack).
- **Capabilities (`backend/src/capabilities/registry.js`)**: the 10 domain tools grouped into 5 capabilities. **Pipeline (`backend/src/pipeline/`)**: execute → verify → compose deterministically; failed sources are listed, nothing succeeded → abstain; `verifier.js` checks figures in LLM-written answers against evidence.
- **10 Domain Micro-Agents (`backend/src/agent/`)**:
  - `dora`: DORA metrics from GitHub, Jira, and PostgreSQL snapshots.
  - `delivery`: Delivery bottlenecks, review cycle turnaround, and Jira blockers.
  - `sbi`: Situation-Behavior-Impact coaching using Jira, 1-on-1 notes, and Slack.
  - `people`: Career progression, 1-on-1s, Google Calendar frequency, Notion career ladders.
  - `sprint`: Sprint capacity, story point velocity, Jira backlog, and calendar PTOs.
  - `retro`: Retrospective generation with thematic clustering (Notion, Jira, GitHub, Slack).
  - `roadmap`: Milestone alignment and drift detection across Jira, GitHub, Notion.
  - `okr`: Quarterly OKR pacing scores and KPI progress evaluation.
  - `sop`: SOP compliance, ADR governance, architecture decision records, review SLAs.
  - `critic`: Audit and critique draft EM status reports, dossiers, and performance summaries.
- **MCP Ecosystem (`backend/src/mcp/`)**:
  - `jiraOAuth.js` & `jira.js`: Jira OAuth 2.0 PKCE flow, JQL search, and issue retrieval.
  - `notion.js` & `notionOAuth.js`: Native Notion REST API and database query tools.
  - `github.js` & `githubOAuth.js`: Repo-scoped PAT/OAuth, PR search, and DORA events.
  - `slack.js`: Slack Web API channel search and messaging.
  - `google.js`: Google Calendar REST API event listing and schedule inspection.
  - `baseToolHarness.js`: Standardized circuit breaker, backoff, and execution logging.
- **RAG Retriever (`backend/src/rag/retriever.js`)**: Single-pass answer synthesis with HyDE query transformation and Reciprocal Rank Fusion (RRF CTE).
- **Database Layer (`backend/src/db/`)**: `postgres.js` core (pool, `withTransaction`), `migrator.js` + numbered SQL in `migrations/` (never edit an applied migration; add a new one), table methods in `repositories/*` mixed into the same `db` object.
- **Workers**: `src/worker.js` (`npm run worker`, compose `worker` service); `WORKERS_IN_PROCESS=true` runs them inside the API for `npm run dev`.

## Skills

Task-specific procedures live in `.agents/skills/<name>/SKILL.md` (shared with other coding agents; index in `.agents/SKILLS.md`). `.claude/skills` is a symlink to that folder, so Claude Code loads them. Keep each skill's `description` saying what it covers and when to use it, and update the skill when the code it describes changes. `AGENTS.md` is the equivalent of this file for other agents; keep the two consistent.

## Development & Test Commands

### Backend (from `/backend`)
```bash
# Start development server with auto-reload
npm run dev

# Build ESM JavaScript output
npm run build

# Lint (no-undef, no silent catches)
npm run lint

# Unit tests (Jasmine). Set TEST_DATABASE_URL to also run the real-Postgres integration specs.
npm test

# Evaluation suite (needs Ollama with qwen3:8b-q8_0; dev routes need ENABLE_DEV_EVAL_ROUTES=true)
npm run evaluate
npm run eval:multi-agent
npm run eval:rag
npm run eval:pre-llm
```

### Python AI Service (from `/services/python-ai-service`)
```bash
# Pytest (live-judge tests skip without Ollama) and ruff
uv run pytest
uv run ruff check .
```

The DeepEval judge tests (`tests/test_deepeval_agent_trajectories.py`) grade real agent answers stored in `tests/fixtures/agent_outputs.json`. After changing an agent's output, regenerate them and commit the diff:
```bash
cd backend && node scripts/generate-judge-fixtures.mjs
```


### Frontend (from `/frontend`)
```bash
# Start Vite dev server (port 3000)
npm run dev

# Build production bundle
npm run build

# Component tests (Vitest)
npm test
```

### Full Container Management (from project root)
```bash
# Start all containers in background
docker compose up -d --build

# Check container status
docker compose ps

# View container logs
docker compose logs -f backend python-ai-service postgres redis langfuse
```

## Service Topology & Ports

1. **Frontend Cockpit**: `http://localhost:3000` (Admin Portal at `http://localhost:3000/admin`)
2. **Backend Express API**: `http://localhost:4000/api/v1` (`/health`, `/chat`, `/sessions`, `/admin/*`, `/actions`, `/docs`, `/metrics`). The `/api/*` paths are a deprecated alias that sends deprecation headers.
3. **Python AI Microservice**: Port 8000 (REST)
4. **PostgreSQL 16**: Port 5432 (`taskflow_backend`, `taskflow_ai`, `temporal`)
5. **Analytics DB (Langfuse)**: Port 5433 (`langfuse_db`)
6. **Langfuse UI**: `http://localhost:3001`
7. **Promptfoo Matrix Server**: `http://localhost:15500`
8. **Adminer Database Explorer**: `http://localhost:8080`
9. **Temporal Web UI**: `http://localhost:8233`
10. **Ollama Local LLM**: `http://localhost:11434` (`qwen3:8b-q8_0`, `nomic-embed-text`; set up with `scripts/setup-ollama-models.sh`)

## Architectural Guidelines & Rules

- **Local LLM by default**: All inference runs against local Ollama (`qwen3:8b-q8_0`). A cloud provider is opt-in only (`LLM_DEFAULT_PROVIDER` + explicit enable). New code calls models through `llm/gateway.js` (JSON-schema output, one repair turn, then `LLM_INVALID_OUTPUT`).
- **1-Tool Sub-Agent Bounding**: Sub-agents in LangGraph are bounded to maximum 1 tool per call for local SLM accuracy >95%.
- **Zero Misleading Fallbacks**: Fallbacks return real PostgreSQL snapshots and say so (provenance `mode: snapshot`). Missing data is `null` / `n/a` / `NO_DATA`, never a default number, invented record or assumed target. Errors use `core/errors.js` codes; handled errors go through `core/safe.js` (`swallow`, `recordHandledError`), never empty catches.
- **Writes need approval**: the model can only draft Slack posts (HITL via Temporal); nothing posts if approval cannot be requested.
- **Non-Blocking Telemetry**: Tracing calls to Langfuse must be non-blocking and never crash request lifecycles.
- **Test Integrity**: Never push without running backend lint + tests (544 specs, 0 failures; set `TEST_DATABASE_URL` so the Postgres specs run) and Python tests (49 passed, 9 live-judge tests skipped without Ollama). Frontend: `npm test` (21) and `npm run build`.