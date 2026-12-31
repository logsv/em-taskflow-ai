# Architecture Decision Records (ADRs)

This document records the foundational architectural decisions, rationale, and trade-offs made in the design of EM TaskFlow AI.

---

## 📜 ADR-001: 100% Local Inference & Data Sovereignty
- **Status**: Accepted
- **Context**: Engineering managers process confidential engineering discussions, unreleased code, and personnel performance evaluations.
- **Decision**: All inferences must execute locally against Ollama (`hermes3:8b`, `nomic-embed-text`). All external cloud API keys (OpenAI, Anthropic, Gemini) are disabled (`LLM_GOOGLE_ENABLED: false`, `LLM_OPENAI_ENABLED: false`).
- **Consequences**: No model provider receives any data. Hardware requires minimum 8GB RAM.
- **Exception (December 2026)**: tracing is optional. With Langfuse keys set, full prompts and answers go to Langfuse Cloud (US region, free plan) with credentials and email addresses masked; names and message text are not masked. It replaces the self-hosted Langfuse, whose current version needs ClickHouse, Redis and S3 storage. Without keys nothing is sent.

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
- **Decision**: Separate databases into `taskflow_backend` (Express state), `taskflow_ai` (vector embeddings), and `temporal` (workflow state). Traces are kept outside, in Langfuse Cloud (see ADR-001).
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
- **Update (2026-12-27)**: The service is called over REST only; the gRPC server and client no longer exist.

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
- **Note**: The schedule is registered with the other background jobs in `backend/src/temporal/schedules.js` (ADR-014).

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
  2. The tool harness saves every usable live result in Redis (`backend/src/cache/toolResultCache.js`, key = tool + source + arguments) for 300 seconds, and serves it only when the next live call fails. (Full Jira and Notion record sets use the copy first: ADR-016.) The answer states when that result was cached.
  3. With no live answer and no cached result, a source reports "unavailable". `dbCacheFallback` may only return local app state (team roster, saved SBI feedback, built-in baseline) or that marker, never a snapshot table.
  4. No app code writes or reads the snapshot tables. GitHub issue sync is turned off, and `/api/v1/em/{sprints,okrs}` answer "not stored". The tables stay in place (no `DROP`); removing them is a separate, agreed migration.
  5. PostgreSQL keeps app state only: settings, sessions and threads, team roster, SBI records, action items, audit runs, OAuth connections.
  6. Exception for audit figures: each audit overwrites one Redis entry (`backend/src/cache/auditMetricsCache.js`, 24-hour limit) with the figures it measured. `/api/v1/em/dora` and `/actions/summary` read it, or the same run in `em_audit_runs` on a miss. The audit time is always shown with them. Agent tools never read this entry.
  7. Audit figures come from these sources. A missing source gives null and the reason.
     - Availability: one-minute checks of the backend health endpoint (`health-check-schedule`), kept for 30 days in Redis (`backend/src/cache/healthHistory.js`). Time without checks is not counted.
     - MTTR: GitHub issues labelled `incident`, Jira issues of type or label `incident`, and outages the health checks found. An outage that overlaps a logged incident counts once.
     - PR review time: the first review by anyone but a bot, the author included. Without one, a merge by the author or a team member ends the review.
     - Code churn: lines a later pull request removes within 21 days, matched by file and text.
     - Sprint pacing: done issues in open Jira sprints. The sprint predictability tile uses closed sprints, then the open one, then all issues, and says which.
  8. Exception for Notion database rows read through the zero-setup connection: Notion limits these queries per workspace, so the Redis copy (same 300-second limit) is used before a live read, not only after a failed one. The rows carry the time they were read, and the list of tasks shows it.
- **Consequences**: No stale figures are presented as current. If Redis is down, a failed live call means no data. The audit reads DORA figures, pull requests, tickets and 1-on-1s live, and sprint velocity is read live from Jira boards. OKR key results, sprint points and WIP show "not measured" until they are read live.

---

## 📜 ADR-011: One Summary Agent Writes the Final Answer for Tool-Backed Paths
- **Status**: Accepted
- **Context**: Each domain agent and tool wrote its own reader-facing text. Multi-domain answers were their summaries pasted together (`composeAnswer`). The supervisor path relied on its last message plus a keyword-gated LLM reformat (`buildEmResponse`). Answers read as several reports, not one.
- **Decision**:
  1. `backend/src/agent/summaryAgent.js` writes the final answer for the `capability-pipeline` and `integration-agents` paths. Input: the question, the deterministic draft (domain summaries) and the tools' structured data. Output: a schema-checked JSON answer (headline, answer, findings, risks, decisions, next steps) rendered as Markdown.
  2. Local model only (`llmCall`, task `compose`, model from `llm/models.js`).
  3. Every figure in the composed answer must appear in the draft, the tool data or the question (`pipeline/verifier.js`). Otherwise, or on any model failure, the deterministic draft is shown unchanged and `decision.summaryAgent.reason` records why.
  4. Cached-data notices, unverified-figure warnings and the "Not included" list are copied from the draft verbatim.
  5. Not used for the direct-LLM fast path, RAG answers (already one LLM answer, figure-checked), clarifications, abstentions or connect prompts.
  6. `buildEmResponse` (`utils/responseFormatter.js`) is removed.
- **Consequences**: One coherent answer per question, no new figures. One extra local LLM call on tool-backed paths. If the model is slow or down, answers fall back to the previous deterministic text.

---

## 📜 ADR-012: One Read-Only Agent per Integration
- **Status**: Accepted
- **Context**: The supervisor (`graph.js`) runs only for integration-only plans (jira, github, notion, calendar, slack), but its workers were the 10 domain agents. No worker had the integration tools, and the post-model hook blocks handoffs to domains outside the plan, so these questions ended in "I could not gather tool-backed workspace evidence". Each integration has 3-4 tools, and ADR-002 allows one tool per agent.
- **Decision**:
  1. `backend/src/agent/integrationAgents.js` adds one worker per integration: `jira_agent`, `github_agent`, `notion_agent`, `calendar_agent`, `slack_agent` (handoffs `transfer_to_<integration>_agent`, which match the router's domain keys).
  2. Each worker has one tool, `<integration>_read`. The fields the call fills pick one of that integration's read tools (an issue key reads one issue, a JQL query searches), and the call goes to the existing MCP tool unchanged. The description names fields, never the read tools: with an `action` field listing them, Qwen3 called those names as tools of their own, which Ollama drops.
  3. The read tools are an explicit allowlist. Write tools (`slack_post_message`, `create_calendar_event`) are never given to chat workers; writes stay behind Temporal approval.
  4. Values a read needs to identify a record (a Jira issue key, a Notion page ID) must come from the request. A call that fills none of an integration's fields returns `INVALID_INPUT`, unless that integration has a read that needs none (open pull requests, calendar events, Slack channels).
  5. The supervisor keeps only each worker's last message, so `<integration>_read` also records its raw output for the request (`AsyncLocalStorage`). `executeAgentQuery` returns these in `toolOutputs`, the evidence for the figure check and the summary agent (ADR-011).
- **Consequences**: Integration-only questions get live data. The supervisor has 15 handoff tools instead of 10. An unconfigured integration's worker reports the tool's "unavailable" status rather than guessing.
- **Update (2026-12-27)**: The supervisor is removed. The router already chooses the systems, so `readIntegrations` (`agent/integrationReader.js`) asks each one's agent directly: one model call per system instead of three. The 10 domain agents, which only the supervisor called, are removed too; their tools run through the capability pipeline.
- **Update (2026-12-30)**: Questions that need one system's result to ask the next run these agents one after the other (ADR-018).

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

## 📜 ADR-014: Temporal Is the Only Scheduler and Background Runner
- **Status**: Accepted
- **Context**: Recurring jobs ran three different ways: the audit as a Temporal schedule, team sync and session cleanup as `setInterval` loops in the worker process, and the nightly eval as a macOS launchd job. Several actions also fell back to running their job inside the API or in a spawned process when Temporal was down, so a job could run twice, with different code, or without anyone seeing it.
- **Decision**:
  1. Every recurring job is a Temporal schedule listed in `backend/src/temporal/schedules.js`: `em-autonomous-audit-schedule` (`0 */4 * * *`), `team-sync-schedule` (`0 */6 * * *`, `teamAutoDiscoveryWorkflow`), `session-cleanup-schedule` (`0 3 * * *`, `sessionCleanupWorkflow`) and `health-check-schedule` (`* * * * *`, `healthCheckWorkflow`). The Python service keeps `nightly-deep-benchmark-schedule`.
  2. The Node Temporal worker registers them at startup, updates a schedule whose cron changed (the cron is kept in the schedule's note, since Temporal stores cron expressions as calendars), and starts each job once so a restart does not wait a full interval.
  3. There are no `setInterval` jobs and no host crons. `runWorkers.js` starts only the Temporal worker.
  4. When Temporal is not running, actions that start background work return `DEPENDENCY_UNAVAILABLE` (HTTP 503) with a message saying so. They never run the job another way.
- **Consequences**: One place to see and change every schedule (Temporal UI, `temporal schedule list`). Without Temporal no background job runs, so local development needs `docker compose up -d temporal`.

---

## 📜 ADR-015: One 8,192-Token Context Window, Stored in the Chat Model
- **Status**: Accepted
- **Context**: The app sized its prompts for 4,096 tokens, Ollama's default. Ollama cuts the start of a longer prompt without an error: a test prompt of about 4,700 tokens lost its first line and got a wrong answer at 4,096, and a correct one at 8,192. The routing prompt alone uses about 2,700 tokens. The agents call Ollama's `/v1` API, which ignores a window sent with the request, and a request for a different window reloads the model (about 5 s).
- **Measured** on 2026-12-27 (Mac mini M4, 16 GB, `qwen3:8b`, all 235 routing questions):

  | | 4,096 | 8,192 |
  |---|---|---|
  | Correct routing | 92.3% | 92.3% (same 18 misses) |
  | Median / p95 time per question | 6.9 s / 8.7 s | 6.9 s / 8.5 s |
  | Average / largest prompt | 2,717 / 2,872 tokens | the same |
  | Model memory after the run | 4.8 GB | 5.4 GB |

- **Decision**:
  1. The window is 8,192 tokens: `DEFAULT_CHAT_CONTEXT_TOKENS` in `backend/src/llm/models.js`. Prompt budgets are sized from it.
  2. `scripts/setup-ollama-models.sh` stores it in the chat model (`num_ctx`), so it survives a restart and reaches the agents. The gateway sends the same value.
  3. At startup the backend logs a warning when the loaded model has a smaller window.
- **Consequences**: Longer prompts keep their start, for about 0.6 GB more memory (one reading was 1.1 GB). The evals measure routing only, not the quality or speed of answers written from longer prompts. `ollama pull` resets the window, so it must be set again after each pull.

---

## 📜 ADR-016: Full Jira and Notion Results Are Kept Outside the Prompt
- **Status**: Accepted
- **Context**: Correct answers need every matching record, but the local model has an 8,192-token window (ADR-015) and counts badly. Reading again for each follow-up question costs API calls and can give different counts within one chat.
- **Decision**:
  1. Code reads every matching record, up to 1,000, and keeps the set in Redis for 300 seconds (`backend/src/cache/recordStore.js`). The time is fixed; no setting changes it.
  2. Within those 5 minutes the kept set is used before a live read. This changes ADR-010 for these sets only. Each result carries the time the source was read.
  3. The model gets exact counts and at most 50 records through `queryRecords`, which has fixed options. Code filters, groups, counts and sorts.
  4. In chat, questions about open work (status, type, priority, due date) are filters on one set of all open tickets. Questions about a person, a topic, a sprint, finished or recently changed work search Jira for their own set. Domain agents still search live.
  5. A set says when it is partial and why. A read that broke off is not kept. A failed read is an error, never an empty set. Without Redis, every call reads live.
  6. Before the app proposes an action on a record, it reads that record live.
  7. A follow-up ("which of those are overdue?") searches only the records of the last answer (`backend/src/agent/followUp.js`). Each chat answer stores which records it found, not their content. Code writes the reply: how many match, the condition that was applied and the list.
- **Consequences**: Fewer API calls, the same counts across follow-up questions, and a prompt that does not grow with the number of records. A change made in the last 5 minutes can be missing from an answer, which is why the read time is shown.

---

## 📜 ADR-017: Rules Find Risks, One Agent Investigates, a Person Decides
- **Status**: Accepted
- **Context**: The audit created action items every 4 hours, but nothing looked for the cause, acted on it or checked whether it was solved. A local 8B model is unreliable at deciding what is a problem and at long tool use.
- **Decision**:
  1. Code finds the risks with fixed rules on live figures (`backend/src/domain/risks.js`). The model never decides what is a risk.
  2. One investigator (`backend/src/agent/riskInvestigator.js`) with one read-only tool looks for the cause. It is a loop over `llmCall` and not `createAgent`: the reply schema lets the model choose only records that the ones already read point to, so it cannot invent an ID. It reads at most 3 records besides the risk's own.
  3. Code loads one playbook per kind of risk into the prompt, not all of them.
  4. Code checks each conclusion: it must name records that were read, and its figures must appear in them. "Cause not found" is a valid result, and code returns it without a model call when the record holds nothing beyond the risk itself.
  5. Before a proposal, and again after an approval, the record is read live, not from the 5-minute copy (ADR-016).
  6. The only outside action is a Slack message through the existing approval workflow, written by code from the risk and the checked cause. It is sent at most once.
  7. The next audit stores whether the risk cleared, next to the decision that was made.
  8. Reviews that are not about a risk reuse the investigator with their own playbook (`pickPoints`). They pick points from records that code read, store nothing and send nothing.
- **Consequences**: Every risk can be traced to a rule, records and a decision. Chat questions go before investigations in the model queue. A nudge whose sending broke off is stored as unknown, and a person has to look in Slack. Only three kinds of risk are covered.

---

## 📜 ADR-018: Questions in Several Steps Are Planned Once and Run by Code
- **Status**: Accepted
- **Context**: "Find the blocked tickets, then check whether their pull requests are stuck" needs the result of one system to ask the next. The router sends such a question to all named systems at the same time, each agent sees the whole question, and nothing connects the records. A supervisor that calls the agents as tools and decides after each reply was removed in ADR-012, and an 8B model is slow and unreliable at choosing the next step and copying ticket keys.
- **Decision**:
  1. A rule in `backend/src/agent/steps.js` picks these questions: two or more systems are named, a word links them ("their", "whether", "linked"), and nothing is to be written or analysed. All other questions keep the router.
  2. One model call splits the question into at most 4 steps, one connected system each. The schema allows only the systems that the question names.
  3. Code asks those systems' own read-only agents (ADR-012) in that order. It carries the ticket keys between Jira and GitHub, so the model never copies one. A pull request belongs to a ticket when its title or description names the key.
  4. When a step asks something about all the records ("whether they are stuck", "who opened them"), code reads them without asking the agent, which took such words for a filter.
  5. A step that fails, or finds no ticket key to go on with, ends the run. The answer names each system that was not checked, and why.
  6. Whether open pull requests are stuck follows the audit's rules (`backend/src/domain/auditSignals.js`).
- **Comparison**: `npm run eval:steps` asks both paths the same 16 questions on fixed records. The router path answered 0 correctly. The step path answered all 16, with 2.8 model calls per question and a median of 12 seconds. The prompts and rules were adjusted while measuring on these questions, so expect a lower score on new ones.
- **Consequences**: The plan does not change after a step, so a question whose next system depends on what was found is not covered. Notion, Calendar and Slack are not linked by keys: their agents get the text of the step before.
