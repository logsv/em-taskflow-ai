/**
 * Activities of the risk review (ADR-017): find and re-check risks, investigate them, propose a
 * Slack nudge and store what the manager decided. The rules are in domain/risks.js.
 */
import databaseService from '../db/postgres.js';
import settingsService from '../services/settingsService.js';
import { slackClient } from '../integrations/clients/SlackClient.js';
import { investigateRisk } from '../agent/riskInvestigator.js';
import { readActiveSprints, readRecord } from '../services/riskRecords.js';
import { blockedTicketRisk, draftNudge, sprintRisk, stalledPrRisk } from '../domain/risks.js';
import { recordHandledError } from '../core/safe.js';
import { info } from '../utils/logger.js';

/** Each review can cost several model calls: the rest wait for the next run, oldest first. */
const MAX_REVIEWS_PER_RUN = 5;

/** Risks in the active sprints, or null when Jira could not say. */
async function findSprintRisks() {
  try {
    const { sprints, siteUrl, readAt } = await readActiveSprints();
    return sprints.map((s) => sprintRisk(s, readAt, siteUrl)).filter(Boolean);
  } catch (err) {
    recordHandledError('temporal.riskActivities.findSprintRisks', err);
    return null;
  }
}

/** Read an open risk's record again and store what it says. A failed read leaves the risk open. */
async function recheck(stored) {
  try {
    const { risk } = await readRecord(stored.recordId);
    if (risk) await databaseService.saveFoundRisk({ ...risk, riskKey: stored.riskKey });
    else await databaseService.setRiskOutcome(stored.id, 'CLEARED');
    return risk ? 'STILL_OPEN' : 'CLEARED';
  } catch (err) {
    recordHandledError('temporal.riskActivities.recheck', err);
    await databaseService.setRiskOutcome(stored.id, 'NOT_CHECKED');
    return 'NOT_CHECKED';
  }
}

/**
 * Save the risks this audit found, and check every other open risk again.
 * @param {{ auditRunId: number, delivery: object }} params delivery: the audit's live GitHub and Jira read
 * @returns {Promise<{ found: number, unread: string[], cleared: number, notChecked: number, waiting: number, toReview: number[] }>}
 *   unread: sources that could not be read; waiting: risks left for the next run
 */
export async function trackRisksActivity({ auditRunId, delivery = {} }) {
  await settingsService.initialize();
  const sprintRisks = await findSprintRisks();
  const sources = {
    stalled_pr: delivery.measured === true ? delivery.openPrs.map((pr) => stalledPrRisk(pr, delivery.readAt)).filter(Boolean) : null,
    blocked_ticket: delivery.jiraMeasured === true ? delivery.blockedTickets.map((t) => blockedTicketRisk(t, delivery.readAt)).filter(Boolean) : null,
    sprint_at_risk: sprintRisks,
  };
  const unread = Object.keys(sources).filter((rule) => sources[rule] === null);

  const found = [];
  for (const risk of Object.values(sources).flatMap((risks) => risks || [])) found.push(await databaseService.saveFoundRisk(risk, auditRunId));

  const foundIds = new Set(found.map((r) => r.id));
  const outcomes = [];
  for (const stored of await databaseService.listOpenRisks()) {
    if (foundIds.has(stored.id)) continue;
    if (unread.includes(stored.rule)) {
      await databaseService.setRiskOutcome(stored.id, 'NOT_CHECKED');
      outcomes.push('NOT_CHECKED');
    } else {
      outcomes.push(await recheck(stored));
    }
  }

  const unproposed = (await databaseService.listOpenRisks()).filter((r) => !r.workflowId && r.outcome === 'STILL_OPEN').map((r) => r.id);
  const count = (outcome) => outcomes.filter((o) => o === outcome).length;
  const result = {
    found: found.length, unread, cleared: count('CLEARED'), notChecked: count('NOT_CHECKED'),
    waiting: Math.max(0, unproposed.length - MAX_REVIEWS_PER_RUN), toReview: unproposed.slice(0, MAX_REVIEWS_PER_RUN),
  };
  info({ module: 'riskActivities', action: 'trackRisks', auditRunId, ...result }, 'Checked the risks of this audit');
  return result;
}

export async function investigateRiskActivity({ riskId }) {
  await settingsService.initialize();
  const finding = await investigateRisk(await databaseService.getRisk(riskId), { readRecord });
  await databaseService.saveRiskFinding(riskId, finding);
  info({ module: 'riskActivities', action: 'investigateRisk', riskId, causeFound: finding.causeFound, modelCalls: finding.modelCalls, ms: finding.ms }, 'Investigated a risk');
  return { causeFound: finding.causeFound };
}

/** @returns {Promise<'STILL_OPEN'|'CLEARED'|'NOT_CHECKED'>} from a live read */
export async function checkRiskActivity({ riskId }) {
  await settingsService.initialize();
  return recheck(await databaseService.getRisk(riskId));
}

/**
 * Draft the nudge after reading the record live once more. The approval workflow gets one fixed ID
 * per risk, so a retry cannot ask twice.
 * @returns {Promise<{ workflowId: string, channel: string, message: string } | null>} null when the
 *   problem is gone, or could not be confirmed now
 */
export async function proposeNudgeActivity({ riskId }) {
  if ((await checkRiskActivity({ riskId })) !== 'STILL_OPEN') return null;
  const risk = await databaseService.getRisk(riskId);
  const nudge = { workflowId: `risk-nudge-${riskId}`, channel: slackClient.getCredentials().defaultChannel, message: draftNudge(risk) };
  await databaseService.saveRiskProposal(riskId, { workflowId: nudge.workflowId, channel: nudge.channel, draftMessage: nudge.message });
  return nudge;
}

/** Whether the message reached Slack. A call that broke off may have arrived. */
const NUDGE_STATUS = { SUCCESS: 'SENT', SIMULATED: 'NOT_SENT', FAILED: 'NOT_SENT', NOT_NEEDED: 'NOT_NEEDED' };

/** @param {{ riskId: number, decision: string, decidedBy?: string, channel?: string, message?: string, postStatus?: string }} params postStatus: empty when nothing was to be posted */
export async function saveRiskDecisionActivity({ riskId, decision, decidedBy, channel, message, postStatus }) {
  const nudgeStatus = postStatus ? NUDGE_STATUS[postStatus] || 'UNKNOWN' : 'NOT_SENT';
  await databaseService.saveRiskDecision(riskId, { decision, decidedBy, channel, sentMessage: nudgeStatus === 'SENT' ? message : null, nudgeStatus });
}
