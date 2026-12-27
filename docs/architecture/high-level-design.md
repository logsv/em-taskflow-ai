# High-Level Design & Request Workflow

EM TaskFlow AI answers an Engineering Manager's questions from live workspace data (Jira, GitHub, Notion, Google Calendar, Slack), uploaded documents and chat context. All inference runs on a local Ollama model (default in `backend/src/llm/models.js`). This page shows how one chat request becomes one answer.

---

## 🏛️ System Architecture Diagram

```mermaid
flowchart TD
    classDef primary fill:#1e293b,stroke:#38bdf8,stroke-width:2px,color:#f8fafc;
    classDef fast fill:#064e3b,stroke:#10b981,stroke-width:2px,color:#f8fafc;
    classDef core fill:#312e81,stroke:#818cf8,stroke-width:1.5px,color:#f8fafc;
    classDef agent fill:#1e1b4b,stroke:#a5b4fc,stroke-width:1px,color:#f8fafc;
    classDef storage fill:#0f172a,stroke:#64748b,stroke-width:1px,color:#94a3b8;

    User(["👤 Chat request<br/>ChatApplicationService"]):::primary --> Cache{"⚡ L1 exact cache<br/>+ Redis semantic cache"}:::fast
    Cache -->|"Hit"| UI
    Cache -->|"Miss"| FastPath{"⚡ Fast-path classifier<br/>(rules, no LLM)"}:::primary

    FastPath -->|"Greeting / code / math / follow-up / attachment"| DirectLLM["🤖 Direct local LLM answer"]:::fast
    FastPath -->|"Anything else"| Planner["🧩 Planner: one schema-constrained<br/>LLM call (llmCall task 'plan')"]:::primary

    Planner -->|"Low confidence"| Clarify["❓ Clarification question"]:::fast
    Planner -->|"Documents (rag)"| RAG["🐍 Python AI service (REST :8000)<br/>hybrid retrieval + one LLM answer, figure-checked"]:::core
    Planner -->|"Capability domains"| Pipeline["⚙️ Capability pipeline<br/>10 domain tools, run in parallel, no LLM"]:::core
    Planner -->|"Integration-only domains"| Integration["🔌 5 read-only integration agents<br/>each planned system asked directly"]:::core

    Pipeline --> Summary["✍️ Summary agent (ADR-011)<br/>one answer, every figure checked"]:::core
    Integration --> Summary

    DirectLLM --> UI["💻 React chat, Action Hub & Admin Portal"]:::primary
    Clarify --> UI
    RAG --> UI
    Summary --> UI

    subgraph DBCluster ["🗄️ Database per service"]
        direction LR
        DB_Backend[("🐘 taskflow_backend<br/>app state")]:::storage
        DB_AI[("🤖 taskflow_ai<br/>RAG vectors")]:::storage
        DB_Temporal[("⏳ temporal")]:::storage
    end
```

---

## 🧭 Request Lifecycle

1. **Context preparation** (`application/chat/`, `services/preRouterRewriter.js`): large uploads are compressed before routing (see [Pre-LLM compression](./pre-llm-compression.md)), and a short confirmation ("yes", "go ahead") after a clarification is rewritten back to the original question and plan.
2. **Caching** (`backend/src/cache/`): an L1 exact cache and a Redis semantic cache can answer a repeated question before any model runs.
3. **Fast-path classifier** (`agent/llmRouter.js`, `classifyFastPath`): rules catch greetings, code and math questions, follow-ups over the chat history and questions about an attachment. These go straight to one local LLM call, with no tools.
4. **Planner** (`agent/llmRouter.js`): everything else gets one schema-constrained LLM call that returns a routing plan: intent, domains, confidence, whether tools and RAG are needed. Below the confidence threshold the user is asked to clarify.
5. **Integration check**: integrations the plan needs are checked first. If none of the planned domains can run, the answer is a prompt to connect the missing integration.
6. **Dispatch** (`services/agentService.js`, `runEnforcedPolicy`), first match wins:
   - **Documents** (`rag`): retrieval and answer in the Python AI service over REST. The answer's figures are checked against the retrieved chunks.
   - **Capability domains** (`dora`, `delivery`, `sbi`, `people`, `sprint`, `retro`, `roadmap`, `okr`, `sop`, `critic`): the [capability pipeline](#capability-pipeline) runs the matching domain tools directly.
   - **Integration-only domains** (`jira`, `github`, `notion`, `calendar`, `slack`): each planned system's own [read-only integration agent](./langgraph-supervisor.md) is asked directly, one model call per system. The LangGraph supervisor runs only for a plan that needs tools but names no domain.
   - Otherwise a RAG probe, or a neutral "could not gather tool-backed evidence" answer when tools were required.
7. **Summary agent** (`agent/summaryAgent.js`, ADR-011): for the capability pipeline and the integration agents, one local LLM call writes a single answer from the deterministic draft and the tools' data. Every figure must appear in that evidence or the question; otherwise, or if the model is slow or down, the draft is shown unchanged. Cached-data notices, unverified-figure warnings and the "Not included" list are kept word for word.
8. **Telemetry**: Langfuse Cloud traces and structured logs are written without blocking or failing the request.

---

## ⚙️ Capability Pipeline

`backend/src/capabilities/registry.js` groups the 10 domain tools into 5 capabilities:

| Capability | Domains (tools) |
| :--- | :--- |
| Delivery Health | `dora` (`calculate_dora_metrics`), `delivery` (`analyze_delivery_bottlenecks`) |
| People & Coaching | `people` (`analyze_personnel_growth`), `sbi` (`format_sbi_feedback`) |
| Sprint | `sprint` (`calculate_sprint_plan`), `retro` (`generate_sprint_retro`) |
| Planning & Goals | `roadmap` (`get_roadmap_alignment`), `okr` (`evaluate_okr_progress`) |
| Knowledge & Review | `sop` (`query_sop_compliance`), `critic` (`audit_em_report`) |

`backend/src/pipeline/capabilityPipeline.js` runs the planned tools in parallel with a timeout, checks that each requested domain ran and returned data, and builds a deterministic draft from the tools' summaries. A source that failed is listed under "Not included" with its reason; when nothing succeeded the pipeline abstains. The tools themselves contain no LLM call: they read live data, compute in plain code and report missing data as "not measured".

---

## 🔌 Live Data

Domain tools and integration workers read Jira, GitHub, Notion, Google Calendar and Slack live. A usable live result is kept in Redis for at most 5 minutes and served, with its time, only when the next live call fails (ADR-010). With neither, the source reports "unavailable". PostgreSQL holds app state only (settings, sessions, roster, SBI records, action items, audit runs, OAuth connections).
