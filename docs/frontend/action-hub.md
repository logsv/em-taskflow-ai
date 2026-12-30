# 📋 Interactive EM Action Hub (`/actions`)

The Action Hub shows what waits for the engineering manager: risks with their evidence and a drafted message, and open action items. It is not a ticket board. Tickets stay in Jira and Notion.

---

## 📊 Summary

Four cards at the top: messages **waiting for your decision**, **open action items**, the **engineering health** score of the last audit (click it for the breakdown), and how often the audit runs. A figure that was not read shows as `n/a`. **Run Audit** starts an audit now.

---

## 📥 Inbox

| Section | What it holds |
| :--- | :--- |
| Waiting for your decision | Open risks with a drafted Slack message that nobody has answered yet |
| Other open risks | Risks you already decided on, and risks without a message yet |
| Action items | Every open action item |
| History | Risks that cleared, and action items that are done, dismissed or snoozed |

An action item about the same pull request or ticket as an open risk is shown with that risk, so each problem appears once. A list that could not be read says so and never looks empty.

Each risk shows its rule, its figures, when they were read, the cause, and links to the records behind it. "Cause not found" and "Could not be checked" are stated as such. How risks are found and investigated: [risk review](../autonomous-jobs/autonomous-audit-engine.md#risk-review).

### Deciding on a message

The channel and the final text are always visible. **Edit** changes both.

| You choose | What happens |
| :--- | :--- |
| Send | The record is read live once more, then the message goes to Slack. If the problem is already gone, nothing is sent |
| Dismiss, send nothing | Nothing is sent, and the risk stays open |
| Nothing, for 24 hours | The proposal expires and nothing is sent |

The card then shows the result: sent, not sent, no longer needed, expired, or unknown when Slack did not confirm. A message is sent at most once. If the decision could not be delivered, the card says why. See [approval workflows](../autonomous-jobs/durable-hitl-workflows.md).

---

## 🔍 Action Details Drawer (`ActionDetailsDrawer.jsx`)

**Details** on an action item opens a drawer. There you can also set a due date, snooze the item, or send a reminder on Slack:
- **Impact Rationale**: Clear explanation of why this item matters to team velocity.
- **Deterministic Diagnostic Signals**: Exact API metrics (e.g. `PR #89 waiting 36.4h`, `Deploy Frequency 0.2/day`).
- **Policy Rule Attribution**: Direct link to the governing SOP or ADR rule.
- **In-Drawer Resolution Logger**: Allows the manager to record resolution notes and mark completion with audit trails.

---

## 👥 Team 1-on-1 Cadence & People Pulse

A dedicated view tracking:
- Engineer name, email, and avatar.
- Current career level and next cycle target (`L4 Mid → L5 Senior`, `L5 Senior → M1 EM`).
- Tenure and days since last recorded 1-on-1 check-in.
- 1-Click Slack ping button to schedule overdue syncs.
