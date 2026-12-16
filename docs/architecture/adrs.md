# Architecture Decision Records (ADRs)

This document records the foundational architectural decisions, rationale, and trade-offs made in the design of EM TaskFlow AI.

---

## 📜 ADR-001: 100% Local Inference & Data Sovereignty
- **Status**: Accepted
- **Context**: Engineering managers process confidential engineering discussions, unreleased code, and personnel performance evaluations.
- **Decision**: All inferences must execute locally against Ollama (`hermes3:8b`, `nomic-embed-text`). All external cloud API keys (OpenAI, Anthropic, Gemini) are disabled (`LLM_GOOGLE_ENABLED: false`, `LLM_OPENAI_ENABLED: false`).
- **Consequences**: Zero corporate data leaves private network boundaries. Hardware requires minimum 8GB RAM.

---

## 📜 ADR-002: Bounded 1-Tool Sub-Agent Policy
- **Status**: Accepted
- **Context**: Local 3B-8B parameter Small Language Models experience sharp accuracy drops and hallucinations when presented with $>5$ tools simultaneously.
- **Decision**: Restrict each specialized ReAct micro-agent in the LangGraph supervisor to strictly 1 tool definition per invocation.
- **Consequences**: Increases tool calling accuracy above 95% on local SLMs while keeping individual agent prompts concise and focused.

---

## 📜 ADR-003: Database Per-Service Isolation
- **Status**: Accepted
- **Context**: Mixing RAG document embeddings, application sessions, workflow queue states, and analytical telemetry in a single database creates indexing contention and cross-domain pollution.
- **Decision**: Separate databases into `taskflow_backend` (Express state), `taskflow_ai` (vector embeddings), `temporal` (workflow state), and `langfuse_db` (port 5433 on container `analytics-db`).
- **Consequences**: Strict domain boundaries. Telemetry failures can never crash or lock application tables.

---

## 📜 ADR-004: Hybrid RAG (HyDE + RRF + HNSW + BM25)
- **Status**: Accepted
- **Context**: Pure vector cosine search frequently misses exact keyword hits (e.g. acronyms, ticket IDs, policy names), while pure keyword search lacks semantic nuance.
- **Decision**: Combine dense cosine distance (`<=>` HNSW) and sparse trigram BM25 (`pg_trgm`) via Reciprocal Rank Fusion ($1.0 / (60 + \text{rank})$) in a single SQL CTE query.
- **Consequences**: High precision and recall across both conceptual and exact keyword queries.

---

## 📜 ADR-005: Redis Semantic Vector Cache
- **Status**: Accepted
- **Context**: Repeated similar queries create redundant SLM inference latency and GPU overhead.
- **Decision**: Intercept incoming queries using Redis vector similarity with a 0.95 cosine threshold and domain-adaptive TTLs.
- **Consequences**: Sub-50ms response times for recurring team queries with zero LLM generation cost.

---

## 📜 ADR-006: 100% Python AI Service Delegation & Single-Pass RAG
- **Status**: Accepted
- **Context**: Running embeddings and chunking in Node.js leads to heavy event loop blocking and inconsistent tokenizers. Double-LLM JSON re-formatting adds latency.
- **Decision**: Delegate 100% of RAG chunking, embeddings, and vector operations to a dedicated Python AI Service over gRPC (`ai_service_grpc.py`) with REST fallback. Generate formatted markdown sections directly in a single pass (`Executive Summary`, `Key Insights`, `Citations`), bypassing secondary JSON formatting.
- **Consequences**: Sub-2s RAG turnaround with superior semantic retrieval.

---

## 📜 ADR-007: 5-Tier Production Caching & Dual-Gate Entity Verification
- **Status**: Accepted
- **Context**: Vector similarity cache hits can hallucinate if similar queries mention different entity keys (e.g. `PR #89` vs `PR #92` or `Sprint 41` vs `Sprint 42`).
- **Decision**: Implement a 5-tier caching suite with Dual-Gate Verification (Gate 1 cosine $\ge 0.95$, Gate 2 Strict Anti-Hallucination Entity Alignment check), MCP tool hash cache, and Temporal event-driven cache invalidations.
- **Consequences**: Completely eliminates false entity cache hits while serving repeat queries in $<2\text{ms}$.

---

## 📜 ADR-008: Autonomous Multi-Agent EM Audit & Health Governance
- **Status**: Accepted
- **Context**: Continuous engineering health oversight requires scheduled, durable polling of multi-source tools without manual manager intervention.
- **Decision**: Implement a Temporal 4-hour background cron (`0 */4 * * *`) that orchestrates 4 parallel domain harvests, calculates an Engineering Health Score ($20 \le \text{Score} \le 100$), deduplicates action items into PostgreSQL, and provides multi-channel Slack dispatch and an interactive Action Hub (`/actions`).
- **Consequences**: Autonomous, proactive engineering management decision support.

---

## 📜 ADR-009: API Versioning Strategy & URI Namespace Policy
- **Status**: Accepted
- **Context**: Contract evolution requires strict version boundaries to prevent breaking existing sessions, webhooks, and client UI.
- **Decision**: 
  1. Adopt canonical URI path versioning: `/api/v1/*` for all REST endpoints and OpenAPI 3.1 specifications (`/api/v1/docs/openapi.json`).
  2. Maintain legacy unversioned `/api/*` as an aliased backward-compatibility proxy emitting HTTP `Deprecation: true`, `Sunset`, and `Link: </api/v1/...>; rel="successor-version"` headers alongside `X-API-Version: v1`.
  3. Centralize frontend API communication via `apiClient.js`.
- **Consequences**: Non-breaking zero-downtime migrations and clean Swagger UI exploration.

---

## 📜 ADR-010: Live Integration Reads with a 5-Minute Redis Copy (No PostgreSQL Snapshots)
- **Status**: Accepted
- **Context**: Agent tools fell back to PostgreSQL snapshot tables (`github_issues`, `dora_snapshots`, `sprint_analytics`, `okr_tracker`) when a live call failed. Nothing in the app kept most of them current, so answers could show old data as if it were today's.
- **Decision**:
  1. Agent tools read Jira, Notion, GitHub, Google Calendar and Slack live (`safeExecuteMCPTool` / integration clients).
  2. The tool harness saves every usable live result in Redis (`backend/src/cache/toolResultCache.js`, key = tool + source + arguments) for at most 300 seconds, and serves it only when the next live call fails. The answer states when that result was cached.
  3. With no live answer and no cached result, a source reports "unavailable". `dbCacheFallback` may only return local app state (team roster, saved SBI feedback, built-in baseline) or that marker, never a snapshot table.
  4. No app code writes or reads the snapshot tables. GitHub issue sync is turned off, and `/api/v1/em/{dora,sprints,okrs}` answer "not stored". The tables stay in place (no `DROP`); removing them is a separate, agreed migration.
  5. PostgreSQL keeps app state only: settings, sessions and threads, team roster, SBI records, action items, audit runs, OAuth connections.
- **Consequences**: No stale figures are presented as current. If Redis is down, a failed live call means no data. OKR key results, sprint velocity history and audit DORA/sprint figures show "not measured" until they are read live from Notion / Jira.

---

## 📜 ADR-011: One Summary Agent Writes the Final Answer for Tool-Backed Paths
- **Status**: Accepted
- **Context**: Each domain agent and tool wrote its own reader-facing text. Multi-domain answers were their summaries pasted together (`composeAnswer`). The supervisor path relied on its last message plus a keyword-gated LLM reformat (`buildEmResponse`). Answers read as several reports, not one.
- **Decision**:
  1. `backend/src/agent/summaryAgent.js` writes the final answer for the `capability-pipeline` and `integration-supervisor` paths. Input: the question, the deterministic draft (domain summaries) and the tools' structured data. Output: a schema-checked JSON answer (headline, answer, findings, risks, decisions, next steps) rendered as Markdown.
  2. Local model only (`llmCall`, task `compose`, model from `llm/models.js`).
  3. Every figure in the composed answer must appear in the draft, the tool data or the question (`pipeline/verifier.js`). Otherwise, or on any model failure, the deterministic draft is shown unchanged and `decision.summaryAgent.reason` records why.
  4. Cached-data notices, unverified-figure warnings and the "Not included" list are copied from the draft verbatim.
  5. Not used for the direct-LLM fast path, RAG answers (already one LLM answer, figure-checked), clarifications, abstentions or connect prompts.
  6. `buildEmResponse` (`utils/responseFormatter.js`) is removed.
- **Consequences**: One coherent answer per question, no new figures. One extra local LLM call on tool-backed paths. If the model is slow or down, answers fall back to the previous deterministic text.

---

## 📜 ADR-012: Read-Only Integration Worker Agents in the Supervisor
- **Status**: Accepted
- **Context**: The supervisor (`graph.js`) runs only for integration-only plans (jira, github, notion, calendar, slack), but its workers were the 10 domain agents. No worker had the integration tools, and the post-model hook blocks handoffs to domains outside the plan, so these questions ended in "I could not gather tool-backed workspace evidence". Each integration has 3-4 tools, and ADR-002 allows one tool per agent.
- **Decision**:
  1. `backend/src/agent/integrationAgents.js` adds one worker per integration: `jira_agent`, `github_agent`, `notion_agent`, `calendar_agent`, `slack_agent` (handoffs `transfer_to_<integration>_agent`, which match the router's domain keys).
  2. Each worker has one tool, `<integration>_read`. The fields the call fills pick one of that integration's read tools (an issue key reads one issue, a JQL query searches), and the call goes to the existing MCP tool unchanged. The description names fields, never the read tools: with an `action` field listing them, Qwen3 called those names as tools of their own, which Ollama drops.
  3. The read tools are an explicit allowlist. Write tools (`slack_post_message`, `create_calendar_event`) are never given to chat workers; writes stay behind Temporal approval.
  4. Values a read needs to identify a record (a Jira issue key, a Notion page ID) must come from the request. A call that fills none of an integration's fields returns `INVALID_INPUT`, unless that integration has a read that needs none (open pull requests, calendar events, Slack channels).
  5. The supervisor keeps only each worker's last message, so `<integration>_read` also records its raw output for the request (`AsyncLocalStorage`). `executeAgentQuery` returns these in `toolOutputs`, the evidence for the figure check and the summary agent (ADR-011).
- **Consequences**: Integration-only questions get live data. The supervisor has 15 handoff tools instead of 10. An unconfigured integration's worker reports the tool's "unavailable" status rather than guessing.

---

## 📜 ADR-013: Zero-Setup OAuth Through the Official Remote MCP Servers (Jira, Notion)
- **Status**: Accepted
- **Context**: Connecting Jira or Notion required registering an OAuth app at the provider and copying a Client ID, secret and callback URL into Admin Settings. The official remote MCP servers of Atlassian (`mcp.atlassian.com/v1/mcp/authv2`) and Notion (`mcp.notion.com/mcp`) support OAuth discovery (RFC 9728 / RFC 8414), dynamic client registration (RFC 7591), PKCE S256 and token revocation (RFC 7009). GitHub, Slack and Google Calendar servers do not support dynamic registration.
- **Decision**:
  1. `backend/src/mcp/remoteMcpOAuth.js` connects Jira and Notion with no manual setup: discover the authorization server, register this app as a public client once per issuer and callback URL, then authorization code + PKCE S256 with the existing single-use `state`.
  2. Tokens are stored encrypted under `<name>_mcp`, the registered client under `<name>_mcp_client` (`integration_credentials`, no schema change). Refresh reuses `resolveOAuthTokens` and its row lock. Disconnect revokes at the provider, then deletes the tokens; the registration is kept.
  3. These tokens only work with the MCP server. `RemoteMcpClient` (`integrations/clients/`) calls the server's tools and adapts results to the REST shapes `JiraClient` / `NotionClient` return, so agent tools are unchanged.
  4. Credential order per integration: a token in `.env` / Admin Settings, then the owner's own OAuth app, then the zero-setup connection. Connecting never removes `.env` credentials. Configuring an OAuth app Client ID switches Connect back to that app's flow.
  5. Jira asks only for `read:me read:jira-work offline_access`.
  6. GitHub, Slack and Google Calendar keep their token / own-app paths (`docs/mcp-integrations/auth-setup.md`).
- **Consequences**: Jira and Notion connect with one click. Reads depend on the remote servers' tool names and result shapes; an unexpected shape fails as "unavailable", never as empty data. One extra network hop (the MCP server) per read when this path is used.

---

## 📜 ADR-014: Episodic Chat Memory in `taskflow_backend` with pgvector; the Python Service Only Embeds
- **Status**: Accepted
- **Context**: Thread state and the rolling summary (memory phase 1) keep one conversation coherent, but nothing carries over between threads: what the owner said about an engineer last week ("Alex wants to lead the payments redesign") is lost. The old `episodicMemory.js` searched only the current thread with regular expressions, and its result was never read. `taskflow_ai` holds RAG vectors only, and memories are app state.
- **Decision**:
  1. Memories live in `chat_memories` in `taskflow_backend` (migration 009, pgvector `vector(768)`, partial HNSW index, generated English `tsvector` with GIN index). The migration runs `CREATE EXTENSION IF NOT EXISTS vector`, so the backend database needs the pgvector image or a role allowed to create the extension.
  2. The Python service embeds and stores nothing: `POST /api/v1/embeddings` (at most 32 texts) calls local Ollama (`nomic-embed-text`) and returns the vectors. Embeddings still come from the Python service (ADR-006).
  3. Write, after the answer and in `background()`: one structured local-LLM call reads the user's message and the existing memories most similar to it, and returns `add` / `update` / `invalidate` operations. Only what the user stated is stored. Operations may only target memories the call was shown; content with a figure (a number with a metric unit) is rejected, because metrics are read live (ADR-010). An update inserts a new row and marks the old one superseded; nothing is deleted on the chat path.
  4. Read, before the answer: vector search (only rows embedded with the same model, cosine ≥ 0.6) and keyword search (any shared stemmed word), fused by reciprocal rank, boosted for the engineer in focus and decayed with a 90-day half-life. The top 5 go into the history anchor as dated lines marked "may be out of date, live data wins".
  5. When embeddings are unavailable, reads use keyword search only and writes store rows without a vector; the failure is recorded (`recordHandledError`), never thrown into the request.
  6. Subjects are roster ids (`identityService`) for engineers, normalised names for teams and repositories, else `general`. The deployment has one owner, so memories are not scoped by user.
  7. Tool-backed answers: chat history reaches only the direct-LLM path, so the formatted memories also go to the summary agent (ADR-011) as USER NOTES, separate from EVIDENCE. The agent may cite a note with its date; when a note and the evidence disagree, the evidence wins. Notes hold no metric figures, so they are added to the figure check's sources (for their dates).
  8. Management (Admin → Operations → Chat Memory, `/api/v1/admin/memories`): list and filter, edit in place (re-embedded at once, or later when embeddings are down), delete a memory together with the versions it superseded, and run maintenance now.
  9. Maintenance (`workers/memoryMaintenanceWorker.js`, 1 minute after start, then every 6 hours): retention deletes active memories older than `CHAT_MEMORY_RETENTION_DAYS` (365) and superseded or retracted versions older than `CHAT_MEMORY_HISTORY_DAYS` (30); then every active memory without a vector from the served embedding model is re-embedded, 32 at a time, at most 320 per run.
  10. Connect prompt: when a question cannot run because its integrations are not connected, memories with a vector similarity ≥ 0.72 to the question (at most 3) are shown under the prompt as "From your earlier notes … not live data", dated. Keyword-only matches are never shown there. The threshold was measured on nomic-embed-text: questions about a memory scored 0.74–0.91, unrelated questions sharing its words at most 0.66.
- **Consequences**: Facts carry across threads with no new service or database. One extra local LLM call and one embedding call per qualifying turn (user message of 5+ words), off the request path. Memories outlive the thread they came from (`source_thread_id` is set to NULL on thread deletion); the owner removes them in Admin, and retention removes them after a year. After an embedding-model change, old rows are found by keywords until the next maintenance run re-embeds them. An edit replaces the text in place, so the previous wording is not kept.
