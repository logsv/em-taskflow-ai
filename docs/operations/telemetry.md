# Telemetry & Observability

Observability in EM TaskFlow AI is powered by **Langfuse Cloud**, **OpenTelemetry**, and non-blocking background trace logging.

---

## 📊 Langfuse AI Telemetry

- **Dashboard URL**: `https://us.cloud.langfuse.com` (free Hobby plan: 50,000 units a month, 30 days of history)
- **Capabilities**:
  - Full multi-agent execution trees and worker transitions
  - Token consumption and cost breakdowns per query
  - End-to-end latency breakdowns across MCP tool calls
  - User feedback scores (thumbs up / thumbs down)

---

### What a trace contains

Each chat request is one trace. Model calls, domain tools (with the Jira, GitHub, Notion, Slack and calendar calls each one makes) and the Python service's search and rerank steps are recorded inside it, and the saved answer keeps its trace ID, so feedback and quality scores land on the same trace.

- **Add a step**: wrap the function with `traced(describe, fn)` from `backend/src/utils/tracer.js`, or `@trace_observation("name")` in Python. No other code is needed: the current trace comes from the request context.
- **Follow a request**: logs carry `requestId` and `traceId`; the trace has the same `requestId` in its metadata.
- **Contents**: full prompts and answers, with credentials and email addresses masked. Names are not masked.
- **Left out**: LangGraph's internal steps, and steps that run outside a chat request.
- **Prompts**: each model call records `promptName` and `promptFingerprint`. `npm run eval:sync-prompts` publishes the prompts in `backend/src/agent/prompts.js` to Langfuse with the same name, and the fingerprint in the version's config. Edits made in Langfuse do not change the app and are replaced by the next sync.
- **Keys**: set `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` in `backend/.env`. All three services read it. `LANGFUSE_HOST` is only needed for a server other than Langfuse Cloud US. Without keys nothing is sent.
- **Evaluations and tests**: they send nothing. Evaluation results are in `reports/evaluations/`. Set `LANGFUSE_EVALS=true` for a run to send it, under the environment `evaluation` (Langfuse files dataset runs under its own `sdk-experiment`).

---

## 📜 Logs in Axiom (optional)

The backend, the worker and the Python AI service always log JSON to stdout. When `AXIOM_TOKEN` and `AXIOM_DATASET` are both set, they also send each log line to that Axiom dataset.

| Variable | Purpose |
|---|---|
| `AXIOM_TOKEN` | API token with ingest permission for the dataset |
| `AXIOM_DATASET` | Dataset name |
| `AXIOM_EDGE` | Optional region domain, e.g. `eu-central-1.aws.edge.axiom.co` |

- Set them in `backend/.env`, for Docker Compose and for `npm start`. A root `.env` is not needed.
- Client IP fields, credential fields (such as `Authorization`) and URL query strings are removed before a line is sent. Other log text is sent as is.
- Filter by service with the `service` field: `em-taskflow-backend` (API and worker) or `em-taskflow-python-ai`.
- **Admin → Operations** links to Axiom and shows whether the backend has both variables. It does not check that logs arrive.
- If Axiom is unreachable, those lines are missing in Axiom but remain on stdout. Requests are not affected.

---

## 🛡️ Rule of Zero-Downtime Telemetry

All tracing callbacks in `backend/src/utils/tracer.js` and `services/python-ai-service/app/telemetry/tracer.py` are wrapped in non-blocking handlers. If Langfuse is temporarily unreachable:
1. Tracing errors are logged as warnings.
2. User chat requests, document uploads, and Admin Portal operations continue processing with zero failure.
