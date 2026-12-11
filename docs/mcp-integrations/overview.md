# MCP Integrations & Tool Harness Architecture

EM TaskFlow AI integrates with external developer platforms using the **Model Context Protocol (MCP)** and standardized REST tool harnesses.

---

## 🔌 Supported MCP Integrations

| Service | Protocol / Authentication | Tool Definitions | When the live call fails | HITL Governance |
| :--- | :--- | :--- | :--- | :---: |
| **Atlassian Jira** | OAuth 2.0 PKCE / API Token | `jira_search`, `jira_get_issue`, `jira_create_issue` | Redis copy of the last live result (≤ 5 min), else unavailable | ❌ Direct |
| **Notion** | OAuth 2.0 / Internal Integration Token | `notion_search`, `notion_get_page`, `notion_query_database` | Redis copy of the last live result (≤ 5 min), else unavailable | ❌ Direct |
| **GitHub** | OAuth 2.0 / Scoped PAT (`repo` scope) | `search_issues`, `list_pull_requests`, `get_dora_events` | Redis copy of the last live result (≤ 5 min), else unavailable | ❌ Direct |
| **Slack Web API** | Bot Token (`xoxb-...`) | `slack_list_channels`, `slack_search_messages`, `slack_post_message` | Simulated post / empty list fallback | ✅ Posts Governed via Temporal |
| **Google Calendar** | OAuth 2.0 / API Key | `get_calendar_events`, `calendar_list_events`, `calendar_create_event` | Redis copy of the last live result (≤ 5 min), else unavailable | ❌ Direct |

---

## 🔐 OAuth connection storage (Jira, GitHub, Notion)

Step-by-step setup for every integration: [Setting up authentication](./auth-setup.md). Jira and Notion connect with no setup through the official MCP servers (ADR-013).

Connect from **Admin → Settings** (`/api/v1/mcp/<provider>/oauth/start` → provider → `/oauth/callback`).

- **Where tokens live:** `taskflow_backend.integration_credentials`, one row per provider (migration `005`). Access and refresh tokens are encrypted (AES-256-GCM) by `backend/src/mcp/oauthCrypto.js`; the table also holds expiry, scope, Jira sites (`resources`), `status` (`connected`, `expired`, `error`) and `last_error`. Pending authorization requests are in `oauth_pending_states`: the `state` is stored as a SHA-256 hash and used once.
- **Encryption key:** set `CREDENTIALS_ENC_KEY` (at least 32 random characters, e.g. `openssl rand -hex 32`) in `backend/.env`, with the same value for the API and the worker. Both refuse to start in production without it. In development without a key, tokens are stored unencrypted and a warning is logged; setting a key later re-encrypts each token on its next save. Changing the key makes stored tokens unreadable: the connection shows `error` / `decrypt_failed` and must be connected again.
- **Refresh:** an expired token is refreshed on use. The refresh holds a row lock (`SELECT … FOR UPDATE`), so the API and the worker never use the same rotating refresh token twice. A failed refresh sets `status = expired` with the reason in `last_error`.
- **Who uses the tokens:** every Jira / GitHub / Notion call goes through `JiraClient`, `GitHubClient` and `NotionClient` (tools, team sync, DORA harvest, identity discovery). A connected OAuth token wins over the static token. When OAuth was connected but is expired, the client uses the static token and returns `oauthWarning: 'reconnect_required'`.
- **Jira sites:** if Atlassian returns no Jira site for the account, the callback fails, the status is `error` / `no_accessible_resources`, and the site list is retried at most every 5 minutes.
- **Status:** `GET /api/v1/mcp/<provider>/oauth/status` adds `connection` (`status`, `lastError`, `expiresAt`, `scope`, `hasRefreshToken`, `connectedAt`, `lastRefreshedAt`). It never returns tokens.
- **Connect from chat:** before tools run, the chat checks the integrations the question needs (`backend/src/mcp/integrationAuth.js`, per-capability `integrations` in `capabilities/registry.js`). Integrations that are not connected or have expired come back as `meta.authRequired`, and the chat shows a **Connect** card. The card opens the provider in a popup (`/oauth/start?return_to=chat`). The callback then redirects to `/oauth/done`, which reports back to the chat window and closes, and the question is asked again once. Tools are skipped only when none of the needed integrations can be used. Connections started from Admin still return to Admin Settings.
- **Upgrade:** tokens saved before migration 005 (`user_preferences` keys `mcp.<provider>.oauth.*`) are moved into the table, encrypted, the first time each provider is read, and the old rows are deleted.

---

## 🛡️ Base Tool Harness (`baseToolHarness.js`)

All external MCP integrations inherit from `BaseToolHarness`, which provides:

1. **Circuit Breaker Pattern**:
   - Detects repeated timeouts or upstream 5xx errors.
   - Trips open after consecutive failures to prevent cascading backend latency.
2. **Exponential Backoff & Retries**:
   - Automatically retries transient network hiccups with jittered backoff.
3. **Structured Telemetry & Latency Logging**:
   - Emits non-blocking execution duration metrics to the logger.
4. **Zod Schema Validation**:
   - Validates input arguments before triggering upstream HTTP requests.

---

## ⏳ Temporal Human-in-the-Loop (HITL) Post Governance

For communication channels such as **Slack**, write operations (`slack_post_message`) do not post directly to channels autonomously. Instead:
1. The tool harness dispatches `startSlackPostHITLWorkflow` via Temporal (`slackPostHITLWorkflow`).
2. The message is held in `PENDING_HUMAN_APPROVAL` status.
3. Once an authorized human signals approval via the Admin Portal or REST API, Temporal triggers `postSlackMessageActivity` to dispatch the verified message.

---

## 🗄️ Dual-Layer Database Resiliency

If an external service is offline, unconfigured, or rate-limited:
1. The tool harness catches the exception.
2. Queries the local PostgreSQL cache (`taskflow_backend` tables: `github_issues`, `dora_snapshots`, `sprint_analytics`, `okr_records`).
3. If PostgreSQL is temporarily unreachable, in-memory caches provide a secondary fallback layer.
4. Returns real snapshot data with clear metadata provenance indicators.
