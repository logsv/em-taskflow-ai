---
name: autonomous-em-audit-ops
description: Autonomous EM audit engine in EM TaskFlow AI - the 4-hour Temporal audit cron, health score and trend, action item lifecycle, Slack dispatch with human approval, and the Action Hub UI. Use when changing or debugging audits, action items, health scores, nudges or audit Slack messages.
---

# Autonomous EM Task & Health Audit Engine & Interactive Action Hub Operations

This skill outlines operational procedures, architecture blueprints, database persistence rules, Slack notification modes, and troubleshooting steps for managing the **Autonomous EM Task & Health Audit Engine** and the **Interactive EM Action Hub** in EM TaskFlow AI.

---

## 🏗️ Architecture Blueprint

The Autonomous EM Task & Health Audit Engine runs on a **4-Hour Durable Cron Schedule** (`0 */4 * * *`) powered by **Temporal**, continuously inspecting all 10 domain micro-agents and MCP tools, synthesizing engineering action items, calculating an overall **Engineering Health Score (0–100%)**, and dispatching rich executive briefings to **Slack** with direct links to the **EM Action Hub UI** (`/actions`).

```mermaid
flowchart TD
    subgraph Temporal Engine ["⏱️ Temporal Background Cron Engine (Every 4 Hours)"]
        CRON["Schedule: 0 */4 * * *"] --> WF["emAutonomousAuditWorkflow"]
        ADMIN_BTN["Admin / API 1-Click Trigger"] --> WF
        WF --> H1["harvestDoraAndDeliveryActivity<br/>(PR review wait times, stalled branches >24h)"]
        WF --> H2["harvestPeopleAndCadenceActivity<br/>(1-on-1 gaps >14d, career growth ladders)"]
        WF --> H3["harvestSprintAndOkrActivity<br/>(Story point completion, pacing %, at-risk OKRs)"]
        WF --> H4["harvestSopAndGovernanceActivity<br/>(ADR-008 DB isolation, PR review SLAs, zero cloud keys)"]
        H1 & H2 & H3 & H4 --> SYN["synthesizeAuditAndActionItemsActivity<br/>(Health Score Calculation & Action Deduplication)"]
        SYN --> DB["PostgreSQL 16 (taskflow_backend)<br/>• em_audit_runs<br/>• em_action_items"]
        SYN --> SLACK_ACT["dispatchSlackAuditNotificationActivity"]
    end

    subgraph Slack ["💬 Slack Notification Engine"]
        SLACK_ACT --> SL1["Consolidated Executive Brief (Scorecard)"]
        SLACK_ACT --> SL2["Threaded Subsections (Delivery, People, Sprint, SOP)"]
        IND_NUDGE["Individual Action Nudge (@engineer)"] --> SL3["Targeted Reminder with PR/Jira Link"]
    end

    subgraph UI ["📋 EM Action Hub & Cockpit (/actions)"]
        DB --> REST["REST API: /api/actions/*"]
        REST --> EXEC["📊 ExecutiveSummary (4 decision cards + Health breakdown drawer)"]
        REST --> NA["🚨 NeedsAttentionSection (Top critical/warning risks with 1-click CTA)"]
        REST --> CTRL["⚡ ActionWorkspaceControls (Always-visible Search + Filter Popover + View Switcher)"]
        REST --> KANBAN["🗂️ Kanban Board (Pending / In Progress / Resolved with scannable ActionCards)"]
        REST --> TABLE["📑 Dense List Table (High-density review)"]
        REST --> BULK["📦 BulkActionBar (Floating toolbar: In Progress, Resolve, Share to Slack, Dismiss)"]
        REST --> DRAWER["🔍 ActionDetailsDrawer (Diagnostic signals, policy rules, freshness, resolution editor)"]
    end
```

---

## 🛡️ Core Operational Policies & Rules

1. **Rule of Database Per-Service Isolation (ADR-008)**:
   - All audit runs (`em_audit_runs`) and action items (`em_action_items`) MUST reside strictly in `taskflow_backend` (port 5432).
   - NEVER write action items or audit logs to `taskflow_ai` (vector storage) or `langfuse_db` (analytics port 5433).
   - In-memory fallback arrays (`inMemoryAuditRuns`, `inMemoryActionItems`) ensure backend endpoints NEVER fail or crash even if PostgreSQL is temporarily offline.

2. **Rule of Non-Blocking Slack Dispatch**:
   - Slack notifications must be dispatched with graceful fallback (`SIMULATED` status if `SLACK_BOT_TOKEN` is unconfigured).
   - A network error or timeout when posting to Slack must NEVER abort or fail the audit workflow or REST API responses.

3. **Rule of Deterministic Action Item Deduplication**:
   - Action item IDs must follow predictable deterministic patterns (e.g. `act_pr_42`, `act_1on1_sarah_chen`, `act_okr_dora`) to prevent duplicate cards during successive 4-hour cron runs.

4. **Rule of Strict Explainability & Zero Hallucinated Metrics**:
   - Every action item maps directly to a deterministic diagnostic signal (`PR Review Turnaround Latency`, `1-on-1 Cadence Sync Gap`, `ADR Architecture Governance & Isolation`), exact policy evaluation rule, tool source attribution, and real freshness timestamp.
   - System must NEVER fabricate artificial AI confidence scores or arbitrary percentages.

5. **Health Score Calculation Formula**:
   $$\text{Health Score} = \max\left(20, \min\left(100, 100 - (10 \times N_{\text{critical}}) - (5 \times N_{\text{warning}})\right)\right)$$
   - *Critical triggers*: Stalled PR >36 hours, blocked Jira ticket >3 days, severe SOP violation.
   - *Warning triggers*: Stalled PR >24 hours, overdue 1-on-1 >14 days, at-risk OKR pacing.

---

## 💬 Slack Notification Modes

### 1. Consolidated Executive Brief (`mode: 'consolidated'`)
Posts a single high-impact executive summary scorecard containing:
- Engineering Health Score pill (`🟢 92/100`)
- DORA Performer Tier (`Elite`), Sprint Pacing (`79%`), and SOP Compliance (`100%`)
- Overdue 1-on-1 count and total pending action items
- Top 4 prioritized action items with severity emojis (`🚨`, `⚠️`, `ℹ️`) and assignee handles
- Direct clickable link to the EM Action Hub: `<http://localhost:3000/actions|Open Action Hub ↗>`

### 2. Threaded Subsection Breakdown (`mode: 'threaded_subsections'`)
Posts the Consolidated Executive Brief as the parent message, accompanied by 4 threaded replies:
1. 🚀 **Delivery & DORA Metrics**: Open PR count, review wait times, MTTR, deployment frequency.
2. 👥 **People, 1-on-1s & Growth**: 1-on-1 cadence health, overdue syncs (>14d), career milestone targets.
3. 🎯 **Sprint Velocity & OKR Pacing**: Story points burn-down, pacing percentage, on-track vs at-risk objectives.
4. 🛡️ **SOP, ADR & Governance Compliance**: ADR-008 DB isolation status, PR size limits (<300 lines), zero cloud keys.

### 3. Individual Action Item Nudge
Allows the EM to click **"💬 Nudge"** on any action item to send a targeted reminder to the assigned engineer on Slack with the PR/Jira reference link and suggested next action.

---

## 🗂️ Interactive EM Action Hub UI (`/actions`)

The Action Hub provides an elite, industry-standard decision cockpit for Engineering Managers:

| Component | Best Used For | Features |
| :--- | :--- | :--- |
| **📊 Executive Summary** | At-a-glance Health & Status | 4 decision metric cards (Needs Attention, Overdue, Health Score with weighted breakdown drawer, Automation status). |
| **🚨 Needs Attention Strip** | High-Urgency Morning Triage | Top priority critical/warning cards with SLA countdowns, 1 primary CTA, and secondary overflow actions. |
| **⚡ Workspace Controls** | Instant Filtering & Layout | Always-visible search input with 1-click clear, compact Filter Popover (`⚡ Filter (N)`), active filter chips, and segmented view switcher. |
| **🗂️ Kanban Board** | Daily Standup & Workflow Triage | 3 swimlanes (`Pending Triage`, `In Progress`, `Resolved / Completed`) with scannable action cards (~35% more compact) and keyboard accessibility. |
| **📑 Dense Table** | High-Volume Review & Bulk Operations | Linear/Jira-style table with multi-select checkboxes for batch actions. |
| **📦 Bulk Action Bar** | Multi-Item Batch Operations | Floating bottom-center toolbar for **In Progress**, **Resolve**, **Share to Slack**, **Dismiss**, and **✕ Clear** (`Esc`). |
| **🔍 Action Details Drawer** | Deep Diagnostic Inspection | Slide-out drawer with engineering impact rationale (*Why this matters*), source tool evidence, policy rule explanation, and in-place resolution notes logger. |

### Additional Cockpit Tabs:
- **🛡️ SOP & Architecture Matrix**: Live verification of ADR-008 DB isolation, PR review SLAs, and zero cloud keys.
- **👥 Team Cadence & People Pulse**: Engineer 1-on-1 matrix tracking tenure, career level targets (`L4 Mid → L5 Senior`), and overdue cadence warnings (`⚠️ OVERDUE - 16 Days Ago`).
- **📊 Sprint & DORA Velocity**: DORA 4 metrics with 2024 State of DevOps rubric tier ratings (*Elite*, *High*, *Medium*, *Low*).
- **⏱️ Audit Run History**: Historical timeline of cron runs with domain harvest status chips and trigger attribution.

---

## 📡 REST API Reference (`/api/actions`)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/actions` | List action items (filterable by `status`, `category`, `severity`, `assignee`). |
| `GET` | `/api/actions/summary` | Aggregated counters (total, pending, in-progress, completed, critical, health score). |
| `GET` | `/api/actions/sop/compliance` | Live ADR-008 & engineering SOP compliance checklist and score. |
| `PATCH` | `/api/actions/:id` | Update status (`IN_PROGRESS`, `COMPLETED`, `DISMISSED`) with resolution notes. |
| `POST` | `/api/actions/audit/trigger` | Trigger immediate on-demand audit via Temporal or in-process fallback. |
| `GET` | `/api/actions/audit-runs` | List historical audit runs. |
| `GET` | `/api/actions/slack/channels` | List accessible Slack channels for EM dropdown selector. |
| `POST` | `/api/actions/slack/dispatch` | Dispatch executive briefing to Slack in Consolidated or Threaded mode. |
| `POST` | `/api/actions/:id/nudge` | Send targeted Slack nudge to engineer assigned to an action item. |
| `POST` | `/api/actions/batch` | Bulk update action item statuses or batch dispatch to Slack. |
| `GET` | `/api/admin/audit/status` | Retrieve latest audit score and 4-hour cron schedule status. |

---

## 🧪 Verification & Operational Commands

### 1. Execute Backend Unit Test Suite (0 failures)
```bash
cd backend
npm test
```

### 2. Run Specific Audit Specs
```bash
cd backend
npx jasmine test/temporal/emAutonomousAudit.spec.js test/routes/actionsRoute.spec.js
```

### 3. Trigger Manual Audit via cURL
```bash
curl -X POST http://localhost:4000/api/actions/audit/trigger \
  -H "Content-Type: application/json" \
  -d '{"mode": "consolidated", "channel": "#engineering-leadership"}'
```

### 4. Dispatch Briefing to Slack via cURL
```bash
curl -X POST http://localhost:4000/api/actions/slack/dispatch \
  -H "Content-Type: application/json" \
  -d '{"channel": "#engineering-leadership", "mode": "threaded_subsections", "customNote": "EM Weekly Review"}'
```
