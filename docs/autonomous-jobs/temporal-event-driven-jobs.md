# ⏳ Temporal Event-Driven & Scheduled Jobs

EM TaskFlow AI utilizes **Temporal** for durable background execution, distributed job queues, event-driven cache invalidation, and scheduled multi-agent benchmarking.

---

## 🏗️ The Temporal Workflows Catalog

| Workflow Name | Queue Name | Trigger Mechanism | Purpose |
| :--- | :--- | :--- | :--- |
| **`emAutonomousAuditWorkflow`** | `team-sync-queue` | Temporal Cron `0 */4 * * *` or UI Trigger | Orchestrates 4 parallel domain harvests, synthesizes health score, and dispatches Slack notifications. |
| **`slackPostHITLWorkflow`** | `team-sync-queue` | Agent/Admin Slack Request | Holds a drafted Slack message until a person approves, edits or rejects it. Waits 60 minutes, or 24 hours for a risk nudge. |
| **`riskReviewWorkflow`** | `team-sync-queue` | Started by each audit | Checks open risks again, investigates new ones and proposes a Slack nudge for each. |
| **`teamAutoDiscoveryWorkflow`** | `team-sync-queue` | Admin UI or First-Boot Auto-Discovery | Concurrently harvests team profiles from GitHub, Jira, Notion, and Google Calendar, reconciling identities. |
| **`cacheInvalidationWorkflow`** | `team-sync-queue` | Document Mutation / Settings Rotation | Clears outdated answers from the L1 exact and L2 semantic caches. |
| **`RAGIngestWorkflow`** | `rag-ingest-queue` | File Upload (`/api/v1/rag/upload`) | Durable multi-format document chunking, embedding, and HNSW vector index persistence in Python AI Service. |
| **`DeepEvaluationBenchmarkWorkflow`** | `rag-ingest-queue` | Nightly Temporal Schedule (`0 2 * * *`) | Executes multi-agent Golden dataset, DeepEval, Ragas, and EM Tau-Bench evaluation against local SLMs. |

---

## ⚡ Event-Driven Cache Invalidation (`cacheInvalidationWorkflow`)

When documents are uploaded, edited, or deleted, or when MCP credentials change:
1. The backend dispatches `cacheInvalidationWorkflow({ domain, documentFilename, all })`.
2. The `invalidateCacheActivity` executes cross-tier invalidation:
   - Purges matching exact in-memory entries in **Tier 0 L1 LRU Cache**.
   - Removes related vector embeddings and inverted indices in **Tier 1 L2 Redis Semantic Cache**.
3. Ensures zero stale cache hits without introducing external messaging brokers or pub/sub daemons.

---

## 🌙 Scheduled Deep Multi-Agent Benchmarks (`scheduled_deep_benchmark.py`)

Located in [`services/python-ai-service/evaluation/scheduled_deep_benchmark.py`](https://github.com/logsv/em-taskflow-ai/blob/main/services/python-ai-service/evaluation/scheduled_deep_benchmark.py):
- Runs automated evaluation sweeps overnight against the local `qwen3:8b` Ollama instance.
- Measures:
  - **Routing Precision & Recall**: Domain selection accuracy across the domains.
  - **1-Tool Constraint Verification**: Ensures SLM sub-agents invoke max 1 tool per step.
  - **Ragas Faithfulness & Answer Relevancy**: Grounded synthesis verification.
  - **EM Tau-Bench Trajectory Reliability**: Multi-turn dialogue state evaluation.
- Outputs structured JSON reports to `reports/evaluations/benchmark_YYYYMMDD_HHMMSS.json` and sends the scores to Langfuse when `LANGFUSE_EVALS=true`.

---

## 🖥️ Temporal Web UI Explorer

Temporal's visual workflow dashboard is mounted at `http://localhost:8233` (or `http://temporal-ui:8080` internally in Docker). Operators can:
- Inspect active, running, completed, and timed-out workflow executions.
- Review activity retry counts, stack traces, and execution timelines.
- Send human signals (`approveSlackPost`, `rejectSlackPost`) directly from the Temporal UI.
