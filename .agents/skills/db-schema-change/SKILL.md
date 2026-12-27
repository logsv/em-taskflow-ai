---
name: db-schema-change
description: Use when adding or changing a PostgreSQL table, column or index in taskflow_backend or taskflow_ai, adding a new database, or writing any data cleanup.
---

# Database schema change

Background: `docs/architecture/database-isolation.md`, ADR-003.

## 1. Pick the right database

| Data | Database | Schema lives in |
|---|---|---|
| App state (sessions, threads, settings, audit runs, action items, risks) | `taskflow_backend` | `backend/src/db/migrations/NNN_description.sql` |
| RAG chunks, embeddings, search indexes | `taskflow_ai` | `services/python-ai-service/app/services/rag_processor/database.py` |
| Traces / telemetry | none: Langfuse Cloud | do not add tables for them |
| Temporal state | `temporal*` | managed by Temporal; do not touch |

Never put a table in a database it does not belong to.

## 2. Backend (`taskflow_backend`): add a numbered migration

`backend/src/db/migrator.js` runs each `migrations/NNN_description.sql` once, in order, in its own transaction, and records a checksum.

- Add a **new** file with the next free number (`NNN_add_review_sla.sql`). An unmerged branch may already use it, so check the open branches too. Start the file with a one-line `-- NNN: why` comment.
- **Never edit a migration that has been applied.** A changed checksum is a startup error. Fix forward with a new file.
- Use `IF NOT EXISTS` / `IF EXISTS` guards. New columns get a default or are nullable.
- Put the queries for a new table in `backend/src/db/repositories/`, not in `postgres.js`.
- Writes that touch several tables go through `withTransaction`.

## 3. Python (`taskflow_ai`): idempotent DDL

`database.py` creates its schema on startup, so every statement must be safe to run repeatedly (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`).

## 4. Forbidden everywhere

- `DROP`, `TRUNCATE`, `DELETE` without a `WHERE`, or renaming a column in place. To rename: add the new column, backfill, switch the code, and remove the old one in a later migration after agreement.
- Touching `app_settings` rows or real `team_members` rows.

## 5. New database

Add it to `docker/postgres/init-databases.sql`, plus a matching `_test` database if tests need it. Update `docs/architecture/database-isolation.md`.

## 6. Cleanup scripts

Cleanup belongs in `backend/scripts/clean-database.js` (`npm run db:clean`). It must keep `app_settings` and real users, and support `--dry-run`.

## 7. Verify

```bash
cd backend && TEST_DATABASE_URL=postgres://taskflow:taskflow@localhost:5432/taskflow_test npm test   # includes migration integration specs
cd services/python-ai-service && uv run pytest
```
