/**
 * Node.js Temporal Workflows for EM TaskFlow AI
 * Durable execution with parallel tool activities and fault tolerance.
 */

import { proxyActivities, defineSignal, setHandler, condition, log, patched, startChild, ParentClosePolicy, WorkflowIdReusePolicy } from '@temporalio/workflow';

const activities = proxyActivities({
  startToCloseTimeout: '45 seconds',
  retry: {
    initialInterval: '2s',
    maximumInterval: '15s',
    maximumAttempts: 2,
  },
});

/** Sent at most once: a post that may have reached Slack is never repeated. */
const { postSlackMessageActivity } = proxyActivities({ startToCloseTimeout: '45 seconds', retry: { maximumAttempts: 1 } });

/** The local model can queue behind chat questions, so an investigation gets more time. */
const { investigateRiskActivity } = proxyActivities({ startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 2 } });

/** How long the manager has to answer a proposed nudge. */
const NUDGE_APPROVAL_MINUTES = 24 * 60;

/**
 * Signals for Human-in-the-Loop (HITL) Slack Post Approval
 */
export const approveSlackPostSignal = defineSignal('approveSlackPost');
export const rejectSlackPostSignal = defineSignal('rejectSlackPost');

/**
 * Holds a drafted Slack message until a person approves, edits or rejects it, then posts it.
 * Without an answer in time, nothing is posted. With `riskId` the message is a nudge about that
 * risk: the decision is stored with it, and nothing is posted when the problem is already gone.
 */
export async function slackPostHITLWorkflow(params = {}) {
  const {
    channel = '#engineering-retro',
    message = '',
    sprintName = 'Current Sprint',
    requestedBy = 'EM TaskFlow Agent',
    timeoutMinutes = 60,
    riskId = null,
  } = params;
  const draft = { channel, draftMessage: message, sprintName, requestedBy };

  let approval = null;
  let rejection = null;
  setHandler(approveSlackPostSignal, (payload) => { approval = payload || {}; });
  setHandler(rejectSlackPostSignal, (payload) => { rejection = payload || {}; });

  const finish = async (result, decision) => {
    if (riskId) await activities.saveRiskDecisionActivity({ riskId, ...decision });
    return result;
  };

  const answered = await condition(() => Boolean(approval || rejection), `${timeoutMinutes} minutes`);
  if (!answered) {
    const reason = `Human approval window expired after ${timeoutMinutes} minutes`;
    return finish({ status: 'TIMED_OUT', ...draft, reason, posted: false }, { decision: 'EXPIRED' });
  }
  if (rejection) {
    const rejectedBy = rejection.rejectedBy || 'Engineering Manager';
    return finish({ status: 'REJECTED', ...draft, rejectedBy, reason: rejection.reason || 'Draft post rejected by reviewer', posted: false }, { decision: 'REJECTED', decidedBy: rejectedBy });
  }

  const finalChannel = approval.targetChannel || channel;
  const finalMessage = approval.modifiedMessage || message;
  const approver = approval.approver || 'Engineering Manager';
  const approved = { channel: finalChannel, message: finalMessage, sprintName, approver, requestedBy };
  const decision = { decision: finalMessage === message ? 'APPROVED' : 'EDITED', decidedBy: approver, channel: finalChannel };

  if (riskId && (await activities.checkRiskActivity({ riskId })) === 'CLEARED') {
    return finish({ status: 'NOT_NEEDED', ...approved, posted: false }, { ...decision, postStatus: 'NOT_NEEDED' });
  }

  let postResult;
  try {
    postResult = await postSlackMessageActivity({ channel: finalChannel, message: finalMessage, approver, sprintName });
  } catch (err) {
    log.warn('The Slack post did not report back, so it may or may not have been sent', { error: String(err) });
    postResult = { success: false, status: 'UNKNOWN' };
  }
  const posted = postResult.success === true;
  return finish({ status: posted ? 'POSTED' : 'NOT_POSTED', ...approved, posted, postResult }, { ...decision, message: finalMessage, postStatus: postResult.status });
}

/**
 * Follows up on the risks of one audit: checks which open ones cleared, investigates the new ones
 * and asks the manager to approve a Slack nudge for each. Each risk is proposed once.
 */
export async function riskReviewWorkflow({ auditRunId, delivery }) {
  const { toReview, ...summary } = await activities.trackRisksActivity({ auditRunId, delivery });
  let proposed = 0;
  for (const riskId of toReview) {
    try {
      await investigateRiskActivity({ riskId });
      const nudge = await activities.proposeNudgeActivity({ riskId });
      if (!nudge) continue;
      await startChild(slackPostHITLWorkflow, {
        workflowId: nudge.workflowId,
        args: [{ riskId, channel: nudge.channel, message: nudge.message, requestedBy: 'Risk review', timeoutMinutes: NUDGE_APPROVAL_MINUTES }],
        parentClosePolicy: ParentClosePolicy.ABANDON,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      });
      proposed += 1;
    } catch (err) {
      // The risk stays open without a proposal, so the next run tries again.
      log.warn('Risk not reviewed', { riskId, error: String(err) });
    }
  }
  return { status: 'COMPLETED', ...summary, proposed };
}

/**
 * Durable Team Auto-Discovery & Cross-Source Identity Reconciliation Workflow.
 * Executes all 4 tool activities concurrently in parallel!
 */
export async function teamAutoDiscoveryWorkflow(params = {}) {
  // 1. Run GitHub, Jira, Notion, and Google Calendar harvests concurrently in parallel
  const [githubHarvest, jiraHarvest, notionHarvest, gcalHarvest] = await Promise.all([
    activities.fetchGitHubTeamActivity(params),
    activities.fetchJiraTeamActivity(params),
    activities.fetchNotionTeamActivity(params),
    activities.fetchGCalTeamActivity(params),
  ]);

  // 2. Reconcile findings across all tools and persist to taskflow_backend PostgreSQL
  const reconcileResult = await activities.reconcileAndPersistTeamActivity({
    harvestResults: [githubHarvest, jiraHarvest, notionHarvest, gcalHarvest],
  });

  return {
    status: 'COMPLETED',
    syncedCount: reconcileResult.persistedCount,
    toolBreakdown: {
      github: githubHarvest.count,
      jira: jiraHarvest.count,
      notion: notionHarvest.count,
      gcal: gcalHarvest.count,
    },
    members: reconcileResult.members,
  };
}

/**
 * Durable Autonomous EM Task & Health Audit Workflow.
 * Executes parallel domain harvests, calculates health score, persists action items, and dispatches Slack notifications.
 */
export async function emAutonomousAuditWorkflow(params = {}) {
  // 1. Parallel harvests across 4 domains
  const [deliveryHarvest, peopleHarvest, sprintOkrHarvest, sopHarvest] = await Promise.all([
    activities.harvestDoraAndDeliveryActivity(params),
    activities.harvestPeopleAndCadenceActivity(params),
    activities.harvestSprintAndOkrActivity(params),
    activities.harvestSopAndGovernanceActivity(params),
  ]);

  // 2. Synthesize health score, deduplicate & persist action items and audit run
  const synthesisResult = await activities.synthesizeAuditAndActionItemsActivity({
    triggeredBy: params.triggeredBy || 'CRON_4H',
    harvestResults: {
      delivery: deliveryHarvest,
      people: peopleHarvest,
      sprintOkr: sprintOkrHarvest,
      sop: sopHarvest,
    },
  });

  // 3. Follow up on the risks on its own: that takes longer than the audit, and must not fail it
  if (patched('risk-review')) {
    await startChild(riskReviewWorkflow, {
      workflowId: `risk-review-${synthesisResult.auditRun.id}`,
      args: [{ auditRunId: synthesisResult.auditRun.id, delivery: deliveryHarvest }],
      parentClosePolicy: ParentClosePolicy.ABANDON,
    });
  }

  // 4. Dispatch multi-channel Slack notification
  const slackResult = await activities.dispatchSlackAuditNotificationActivity({
    auditRun: synthesisResult.auditRun,
    topActions: synthesisResult.topActions,
    mode: params.slackMode || 'consolidated',
    channel: params.slackChannel,
    notifySlack: params.notifySlack === true,
  });

  return {
    status: 'COMPLETED',
    auditRunId: synthesisResult.auditRun.id,
    healthScore: synthesisResult.auditRun.healthScore,
    actionItemsCount: synthesisResult.actionItems?.length || 0,
    slackResult,
    summary: synthesisResult.auditRun.summaryMarkdown,
  };
}

/**
 * Durable Cache Invalidation Workflow.
 * Executes cross-tier cache invalidation activity across L1 exact, L2 semantic, and Tier 2 tool caches.
 */
export async function cacheInvalidationWorkflow(params = {}) {
  const result = await activities.invalidateCacheActivity(params);
  return {
    status: 'COMPLETED',
    params,
    result,
  };
}


/**
 * Daily session cleanup (`session-cleanup-schedule`, ADR-014): purges chat sessions past the
 * inactivity TTL.
 */
export async function sessionCleanupWorkflow() {
  const result = await activities.purgeInactiveSessionsActivity();
  return { status: 'COMPLETED', ...result };
}

/** One backend health check (`health-check-schedule`), the source of the availability figure. */
export async function healthCheckWorkflow() {
  return activities.checkBackendHealthActivity();
}
