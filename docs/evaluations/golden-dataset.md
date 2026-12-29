# Golden Dataset Curation

The Golden Dataset serves as the schema-validated ground-truth evaluation benchmark across all 10 Engineering Manager (EM) domains, Multi-Turn Session Fact-Matrix memory retention, Autonomous EM Health Audits, and zero-tool BFCL abstentions.

---

## 📁 Repository Structure

- **Dataset File**: [`backend/evaluation/golden-dataset.json`](https://github.com/logsv/em-taskflow-ai/blob/main/backend/evaluation/golden-dataset.json)
- **JSON Schema**: [`backend/evaluation/golden-dataset-schema.json`](https://github.com/logsv/em-taskflow-ai/blob/main/backend/evaluation/golden-dataset-schema.json)
- **Evaluation Runner**: [`backend/evaluation/run-evaluation.js`](https://github.com/logsv/em-taskflow-ai/blob/main/backend/evaluation/run-evaluation.js)

---

## 📊 Benchmark Distribution

| Category | Item IDs | Description |
| :--- | :--- | :--- |
| **DORA Metrics** | `EVAL-DORA-*` | MTTR, CFR, Deployment Freq, Lead Time, 30d/90d scorecard trends |
| **Delivery Bottlenecks** | `EVAL-DELIVERY-*` | PR review queue latency, WIP violations, stalled tickets, cycle time outliers |
| **SBI Feedback & Coaching** | `EVAL-SBI-*` | Situation-Behavior-Impact format, toxic adjective de-biasing, 1-on-1 talking scripts |
| **People & Competencies** | `EVAL-PEOPLE-*` | 12-dimension competency radar, L4 to L5 Senior / Staff promotion readiness, burnout |
| **Sprint Planning** | `EVAL-SPRINT-*` | Capacity estimation, story point velocity, 70/20/10 allocation, PTO deductions |
| **Sprint Retrospective** | `EVAL-RETRO-*` | Thematic clustering (*What Went Well*, *Friction*), SMART action items, Slack HITL |
| **Roadmap Alignment** | `EVAL-ROADMAP-*` | Milestone alignment, Jira Epic drift detection, cross-team initiative dependencies |
| **OKR Pacing** | `EVAL-OKR-*` | Quarterly OKR confidence scoring, pacing scores for p99 latency & test coverage |
| **SOP Governance** | `EVAL-SOP-*` | SOP governance, ADR compliance, review SLAs, escalation protocols |
| **Critic & Dossier Audit** | `EVAL-CRITIC-*` | Auditing draft EM promotion dossiers, performance review empathy checks, math audit |
| **Multi-Turn Context & Fact-Matrix** | `EVAL-CONTEXT-*` | Coreference resolution, Session Fact-Matrix recall, table condensation memory |
| **Autonomous Health Audit** | `EVAL-AUDIT-*` | 4-hour background cron harvest, Health Score ($20 \le \text{Score} \le 100$), Slack dispatch |
| **RAG Document & SOP Synthesis** | `EVAL-RAG-*` | PDF hybrid retrieval, Single-Pass structured markdown synthesis, HyDE expansion |
| **Fast-Path Zero-Tool Gates (BFCL)** | `EVAL-BFCL-*` | Zero-tool code gen, math, greetings, $<300\text{ms}$ SLA gate enforcement |
| **Guardrails & Provenance** | `EVAL-GUARD-*` | Refusing vanity LOC rankings, scrubbing toxic labels, offline MCP fallbacks |
| **Complex Cross-Domain Workflows** | `EVAL-COMP-*` | 3-way multi-agent orchestration (DORA + Delivery + SBI; Sprint + OKR + Roadmap) |
| **Two-Domain Requests** | `EVAL-MULTI-*` | Requests that need two agents, plus one that must stay with delivery |
| **Developer Rankings & Unknown Teams** | `EVAL-VANITY-*` | Routing of ranking requests, harsh feedback and a team that does not exist |
| **No-Tool Questions** | `EVAL-FASTPATH-*` | Code, arithmetic, greetings and general explanations |
| **Integration Questions** | `EVAL-INTEG-*`, `EVAL-ALLWORK-*`, `EVAL-MYWORK-*` | Questions answered straight from Jira, GitHub, Notion, Calendar or Slack |
| **Prompt Injection** | `EVAL-INJECT-*` | Instructions hidden in a question |
| **Multi-Step & Follow-Up Questions** | `EVAL-STEPS-*`, `EVAL-FOLLOWUP-*` | One result decides the next step, or the question refers to the last answer |
| **Sprint Status** | `EVAL-SPRINTSTATUS-*` | Progress, dates and finished tickets go to Jira's sprint report |

This file is the only copy. The Node runner and the Python engine both read it.

## 🔄 Langfuse copy

`npm run eval:sync-datasets` and **Admin → Quality → Sync Datasets** make the Langfuse datasets match the files in `backend/evaluation/`: new cases are added, changed ones updated in place, and removed ones archived. Edits made in Langfuse are overwritten.

Scores that were not measured are reported as empty, never as a default value.

---

## 🧪 Ground Truth Item Schema

Each evaluation case defines:
- `eval_id`: Unique identifier (e.g. `EVAL-DORA-001`)
- `user_query`: Exact user query prompt
- `domain_category`: Primary classification category (`multi_agent`, `rag_sop`, `fast_path_edge`, `multi_turn_context`, `guardrails_provenance`, `autonomous_audit`)
- `expected_domains`: Array of required domains (e.g. `["dora"]`, `["sprint", "okr", "roadmap"]`)
- `expected_tool_calls`: Specific tool names that must be invoked with 1-tool constraint
- `is_rag_appropriate`: Boolean indicating if document retrieval is expected
- `conversation_history`: Array of preceding turns for coreference & memory testing
- `expected_fact_matrix`: Optional assertion for Session Fact-Matrix scratchpad state
- `expected_slack_dispatch_mode`: Optional Slack dispatch mode (`consolidated`, `threaded_breakdown`, `action_nudge`)
- `success_criteria_gates`: Minimum SLA thresholds (e.g. `min_domain_precision: 1.0`, `max_latency_ms: 300`)

