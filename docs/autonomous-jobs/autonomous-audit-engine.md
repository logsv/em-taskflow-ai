# ⏱️ Autonomous EM Task & Health Audit Engine

The **Autonomous Engineering Manager (EM) Task & Health Audit Engine** provides continuous background health auditing, automated multi-domain metric harvesting, multi-channel Slack notifications, and direct dispatch to the interactive **EM Action Hub** (`/actions`).

---

## 🏗️ Architecture Blueprint

The audit engine operates on a **4-Hour Durable Cron Schedule** (`0 */4 * * *`) powered by **Temporal**, executing parallel harvest activities across 10 domain micro-agents and multi-source MCP tools (GitHub, Jira, Notion, Google Calendar, and Slack).

```mermaid
flowchart TD
    CRON["⏱️ Temporal Schedule: 0 */4 * * *"] --> WF["emAutonomousAuditWorkflow"]
    MANUAL["🚀 1-Click Manual Admin / Action Hub Trigger"] --> WF

    subgraph ParallelHarvest ["1. Parallel Multi-Agent Domain Harvests"]
        direction TB
        H1["harvestDoraAndDeliveryActivity<br/>• Open PR turnaround & review wait times<br/>• Stalled branches (>24h SLA)<br/>• DORA 4 metrics snapshot (Deploy, Lead Time, MTTR, Failure Rate)<br/>• Blocked Jira tickets (>3d)"]
        H2["harvestPeopleAndCadenceActivity<br/>• 1-on-1 meeting frequency (Google Calendar)<br/>• Overdue cadence detection (>14d SLA)<br/>• Promotion & career growth targets (L4 → L5 → M1)"]
        H3["harvestSprintAndOkrActivity<br/>• Sprint story points completed vs committed<br/>• Sprint pacing rate % & WIP violations<br/>• Quarterly OKR progress & at-risk pacing scores"]
        H4["harvestSopAndGovernanceActivity<br/>• ADR-008 Database-per-service isolation checklist<br/>• PR size limit compliance (<300 lines)<br/>• Zero cloud keys & non-blocking telemetry compliance"]
    end

    WF --> ParallelHarvest

    subgraph Synthesis ["2. Synthesis & Deterministic Deduplication"]
        SYN["synthesizeAuditAndActionItemsActivity<br/>• Calculate Overall Engineering Health Score (20–100%)<br/>• Deterministically deduplicate action items (act_pr_*, act_jira_*, act_1on1_*, act_okr_*)"]
    end

    ParallelHarvest --> Synthesis

    subgraph Persistence ["3. Database Isolation (taskflow_backend)"]
        DB["PostgreSQL 16 (Port 5432)<br/>• em_audit_runs (Historical audit snapshots & health score trends)<br/>• em_action_items (Stateful action items & resolution logs)"]
    end

    Synthesis --> Persistence

    subgraph Notifications ["4. Multi-Channel Slack Dispatch Engine"]
        SLACK["dispatchSlackAuditNotificationActivity"]
        SL1["1. Consolidated Executive Scorecard (Parent Briefing)"]
        SL2["2. Threaded Subsection Breakdown (4 Domain Replies)"]
        SL3["3. 1-Click Targeted Engineer Nudge (@engineer with PR/Jira context)"]
        SLACK --> SL1
        SLACK --> SL2
        SLACK --> SL3
    end

    Synthesis --> Notifications

    subgraph UI ["5. Interactive EM Action Hub (/actions)"]
        COCKPIT["EM Action Hub Decision Cockpit<br/>• 📊 Executive Summary & Health Score Breakdown<br/>• 🚨 Needs Attention Morning Triage Strip<br/>• 🗂️ Kanban Board (Pending / In Progress / Resolved)<br/>• 📑 Dense Table (Multi-select bulk batch triage)<br/>• 🔍 Action Details Drawer (Signals, Policy Rules & Resolver)<br/>• 👥 Team 1-on-1 Cadence Matrix"]
    end

    Persistence --> UI
```

---

## 💚 Engineering Health Score Formula

The overall Engineering Health Score is calculated deterministically based on active blockers, overdue SLAs, and governance violations:

$$\text{Health Score} = \max\left(20, \min\left(100, 100 - (10 \times N_{\text{critical}}) - (5 \times N_{\text{warning}})\right)\right)$$

### Penalty Triggers
- **🚨 Critical Penalty (-10 pts)**:
  - Pull requests waiting for review $>36\text{ hours}$.
  - 1-on-1 meeting overdue $>20\text{ days}$.
  - Jira tickets blocked in sprint $>3\text{ days}$.
  - ADR-008 per-service database isolation failure or cloud key leakage.
- **⚠️ Warning Penalty (-5 pts)**:
  - Pull requests waiting for review $>24\text{ hours}$ (PR review SLA).
  - 1-on-1 meeting overdue $>14\text{ days}$ (Bi-weekly sync SLA).
  - OKR pacing score $<60\%$ for active quarterly deliverables.
  - Sprint WIP limit violations.

---

## 💬 Multi-Channel Slack Dispatch Engine

The engine provides flexible Slack notification formats tailored for leadership and engineering teams:

### 1. Consolidated Executive Briefing (`mode: 'consolidated'`)
Sends a single high-impact scorecard message to `#engineering-leadership` or a configured target channel:
- **Health Score Pill**: `🟢 92/100 (Elite Performer)`
- **Core KPIs**: DORA Performer Tier (`Elite`), Sprint Pacing (`79%`), and SOP Compliance (`100%`)
- **Key Attention Items**: Overdue 1-on-1 count, stalled PR count, and top 4 prioritized action items with severity badges
- **Direct Deep-Link**: `<http://localhost:3000/actions|Open in EM Action Hub ↗>`

### 2. Threaded Subsection Breakdown (`mode: 'threaded_subsections'`)
Dispatches the Consolidated Executive Brief as the parent message, followed by 4 detailed threaded replies:
1. 🚀 **Delivery & DORA Metrics**: Open PR count, review wait times, MTTR, deployment frequency.
2. 👥 **People, 1-on-1s & Growth**: 1-on-1 cadence health, overdue syncs (>14d), career level targets.
3. 🎯 **Sprint Velocity & OKR Pacing**: Story points burn-down, pacing percentage, on-track vs at-risk objectives.
4. 🛡️ **SOP, ADR & Governance Compliance**: ADR-008 DB isolation status, PR size limits (<300 lines), zero cloud keys.

### 3. Targeted Engineer Action Item Nudges
Allows the Engineering Manager to click **"💬 Nudge"** on any action item card or table row in the UI to dispatch a targeted reminder to the assigned engineer on Slack (`@alex-dev`, `@sarah-c`) with context, PR/Jira links, and suggested talking points.

---

## 🔎 Risk Review {#risk-review}

After each audit, `riskReviewWorkflow` follows up on three kinds of risk (ADR-017). The rules are fixed and live in `backend/src/domain/risks.js`:

| Risk | Rule |
| :--- | :--- |
| Stalled pull request | Open for more than 24 hours |
| Blocked ticket | A blocked status, a flag, or an open ticket it waits on |
| Sprint at risk | The share of finished tickets is at least 20 points behind the share of time used |

1. **Track** (`trackRisksActivity`): saves each risk with its record, link, figures and read time in `em_risks`. The same open problem stays one row. Every other open risk is read again live and stored as `CLEARED`, `STILL_OPEN` or `NOT_CHECKED`. A failed read never clears a risk.
2. **Investigate** (`investigateRiskActivity`): the local model looks for the cause, with one read-only tool, at most 3 more records and the one playbook that fits. A cause counts only when it names records that were read and its figures appear in them. Otherwise the result is "cause not found".
3. **Propose** (`proposeNudgeActivity`): reads the record live again and, if the problem is still there, asks the manager to approve a drafted Slack message.

Each risk is proposed once. After a rejection or an expired request it is not proposed again, unless the problem clears and comes back. One run investigates at most 5 risks; the rest wait for the next run.

---

## 🛡️ In-Process Fallback Engine

If the Temporal server is offline or restarting:
1. The backend automatically switches to an in-process orchestration fallback (`teamSyncWorker.js` / async harvest handler).
2. The 4 domain harvests execute via Node.js `Promise.all()`.
3. Action items and health scores are persisted directly to PostgreSQL.
4. The user is informed via clear status indicators without API interruption.
