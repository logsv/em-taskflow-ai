# 🤝 Durable Human-in-the-Loop (HITL) Workflows

EM TaskFlow AI implements durable **Human-in-the-Loop (HITL)** governance powered by **Temporal Workflows** for high-impact outbound communications, specifically automated retrospective summaries and leadership Slack broadcasts.

---

## 🎯 The Need for HITL Governance

While local SLMs excel at synthesizing data from GitHub, Jira, and Notion, publishing messages directly to public corporate channels without human review risks accidental tone misalignments, incorrect metric attributions, or noisy interruptions.

Temporal's durable state machine architecture allows the system to generate rich draft communications, put the workflow to sleep in an approval queue, and wait days or hours for human confirmation without consuming CPU resources.

---

## 🏗️ `slackPostHITLWorkflow` Execution Lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor EM as 👤 Engineering Manager / Operator
    participant API as 📡 REST API (/api/v1/admin/temporal/slack-post)
    participant WF as ⏳ Temporal Workflow (slackPostHITLWorkflow)
    participant Act as ⚡ Worker Activity (postSlackMessageActivity)
    participant Slack as 💬 Slack Web API

    EM->>API: 1. Request Retrospective / Briefing Post
    API->>WF: 2. Start slackPostHITLWorkflow({ message, channel, sprintName })
    Note over WF: Workflow sleeps in durable state<br/>Register signals: approveSlackPost, rejectSlackPost<br/>Timeout: 60 minutes
    WF-->>API: 3. Return workflowId & PENDING_HUMAN_APPROVAL status
    API-->>EM: 4. Display Draft Post in Admin / Action Hub

    alt Human Approves Post
        EM->>API: 5a. POST /slack-post/approve (with optional message edits)
        API->>WF: 6a. Signal approveSlackPost({ approved: true, modifiedMessage })
        WF->>Act: 7a. Execute postSlackMessageActivity()
        Act->>Slack: 8a. POST https://slack.com/api/chat.postMessage
        Slack-->>Act: 9a. Message ts & channel confirmation
        Act-->>WF: 10a. Result: POSTED (ts: 17253...000)
        WF-->>EM: 11a. Completed workflow status
    else Human Rejects Post
        EM->>API: 5b. POST /slack-post/reject ({ reason })
        API->>WF: 6b. Signal rejectSlackPost({ approved: false, reason })
        WF-->>API: 7b. Result: REJECTED (No message posted to Slack)
    else Approval Window Expires (>60 mins)
        Note over WF: Timeout timer fires
        WF-->>API: 7c. Result: TIMED_OUT (Draft held, message not posted)
    end
```

---

## ⚙️ Outcomes

The workflow is in `backend/src/temporal/workflows.js`. It waits for the signal `approveSlackPost` or `rejectSlackPost`.

| Status | When | Posted |
| :--- | :--- | :--- |
| `POSTED` | Approved, with or without edits, and Slack confirmed the message | Yes |
| `NOT_POSTED` | Approved, but Slack refused it, is not connected, or did not answer. `postResult.status` says which | No, or unknown |
| `REJECTED` | Rejected | No |
| `TIMED_OUT` | Nobody answered in time (60 minutes, or 24 hours for a risk nudge) | No |
| `NOT_NEEDED` | A risk nudge was approved, but a live read showed that the problem is gone | No |

A message is sent at most once. A call to Slack that broke off is reported as unknown and never repeated.

Nudges proposed by the [risk review](./autonomous-audit-engine.md#risk-review) use this workflow with the ID `risk-nudge-<risk id>`. The decision is stored with the risk. You decide on them in the [Action Hub inbox](../frontend/action-hub.md#inbox).

Approve and reject answer with an error when the decision was not delivered: `409` when the message no longer waits for one, `503` when Temporal is not reachable or did not confirm.

---

## 📡 REST API Management Endpoints

| Method | Canonical Endpoint | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/v1/admin/temporal/slack-post/request` | Initiates a draft Slack post in the Temporal HITL queue. |
| `POST` | `/api/v1/admin/temporal/slack-post/approve` | Dispatches approval signal (with optional edited message). |
| `POST` | `/api/v1/admin/temporal/slack-post/reject` | Dispatches rejection signal and cancels message delivery. |
| `GET` | `/api/v1/admin/risks` | Lists the risks the audit found, with evidence, drafted nudge, decision and outcome. |
| `GET` | `/api/v1/admin/temporal/slack-post/status?workflowId=...` | Queries current workflow execution state and close status. |
