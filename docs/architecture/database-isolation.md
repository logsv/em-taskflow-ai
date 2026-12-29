# Database Per-Service Isolation (ADR-008)

EM TaskFlow AI enforces strict **Database Per-Service Isolation** on one PostgreSQL server: `taskflow_backend` for the app, `taskflow_ai` for document vectors, and `temporal` and `temporal_visibility` for Temporal. No service reads another one's database. Traces are in Langfuse Cloud.

---

## 🗄️ Database Topology

```mermaid
graph TD
    subgraph AppHost ["Node.js Express Application (Port 4000)"]
        BackendApp["TaskFlow Backend API"]
    end

    subgraph PythonHost ["Python AI Service (REST, port 8000)"]
        PythonApp["Python RAG & Evaluation Engine"]
    end

    subgraph TemporalHost ["Temporal Server (Port 7233 / UI 8233)"]
        TemporalApp["Temporal Workflow Engine"]
    end

    BackendApp -->|App State| DB1[("🐘 taskflow_backend<br/>Port 5432")]
    PythonApp -->|Vector Chunks & HNSW| DB2[("🤖 taskflow_ai<br/>Port 5432")]
    TemporalApp -->|Workflows & Queues| DB3[("⏳ temporal & temporal_visibility<br/>Port 5432")]
```

---

## 🔒 Key & Credential Preservation Rules (STRICT)

1. **`app_settings` Immunity**:
   - `app_settings` in `taskflow_backend` houses live user API keys (`JIRA_API_TOKEN`, `GITHUB_TOKEN`, `NOTION_API_KEY`, `GOOGLE_CALENDAR_API_KEY`, `SLACK_BOT_TOKEN`) and Ollama model configs.
   - It is strictly forbidden to drop, truncate, or wipe `app_settings` during database cleanup, migration, or runtime resets.
2. **Real User Profile Immunity**:
   - Real user profiles (`logsv`, admin emails, lead engineering managers) in `team_members` are never deleted during test fixture cleanups or mock resets.
3. **Secret Masking**:
   - When updating settings via UI or API, existing masked secret fields (`******`) in PostgreSQL are always retained and never replaced with empty strings.
