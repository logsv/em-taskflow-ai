# backend/AGENTS.md

Node 22, ES Modules (`"type": "module"`), Express. Read the root `AGENTS.md` first.

## Layout

| Path | Purpose |
|---|---|
| `src/index.js` / `src/worker.js` | API entry / background workers entry (`npm run worker`) |
| `src/routes/v1/` | Canonical REST API (`/api/v1/*`). Legacy `/api/*` is aliased by `routes/legacyRouteGate.js` (ADR-009). New endpoints go in `v1` only. |
| `src/application/` | Use-case layer (chat, session, upload, feedback, health) |
| `src/services/agentService.js` | Fast-path classifier → LLM planner → capability pipeline or integration agents |
| `src/capabilities/registry.js` | The 10 domain tools grouped into 5 capabilities |
| `src/pipeline/` | Execute → verify → compose; `verifier.js` checks figures against evidence |
| `src/llm/` | `gateway.js` (constrained JSON output), `models.js` (default model names) |
| `src/agent/` | Domain tools, integration agents, router. See `src/agent/AGENTS.md` |
| `src/mcp/`, `src/integrations/clients/` | External tools and HTTP clients. See `src/mcp/AGENTS.md` |
| `src/db/` | `postgres.js` (pool, `withTransaction`), `migrator.js` + numbered SQL in `migrations/`, table methods in `repositories/` |
| `src/core/` | `errors.js` (error taxonomy), `safe.js` (handled-error helpers), `metrics.js` |
| `src/pythonAi/client.js` | REST client for the Python AI service (RAG retrieval, chunking, embeddings) |
| `src/cache/` | L1 exact cache, Redis semantic cache, tool cache, invalidation |
| `src/temporal/` | Workflows, activities, worker |
| `test/` | Jasmine specs, mirrors `src/` (`test/agent/`, `test/db/`, ...) |
| `evaluation/` | Golden dataset and evaluators (`npm run evaluate`) |

## Commands

```bash
npm start            # API on :4000 (set WORKERS_IN_PROCESS=true to run workers inside it)
npm run lint         # eslint: no-undef, no silent catches
npm test             # all specs; set TEST_DATABASE_URL to include test/db/*.integration.spec.js
npx jasmine --config=jasmine.json test/agent/llmRouter.spec.js   # one spec file
npm run db:clean     # removes test/demo residue; preserves app_settings and real team_members
```

## Rules

- Put a spec for changed behaviour in the matching `test/<area>/` folder. Do not create new top-level test folders.
- Schema changes follow the `db-schema-change` skill: a new numbered migration, never an edit to an applied one.
- Multi-step writes go through `withTransaction`.
- RAG retrieval, chunking and embeddings belong to the Python service (call it through `src/pythonAi/client.js`). Do not reimplement them here.
- Model names come from `src/llm/models.js`. Do not hard-code them.
- Fallback paths return real DB data or a neutral "unavailable" status, and record the error (`core/safe.js`).
