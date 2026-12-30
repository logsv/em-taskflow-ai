/**
 * The risks the audit looks for. Fixed rules on live figures: no model decides what is a risk.
 * Each risk names its record and keeps the figures behind it and when they were read.
 */
const HOUR_MS = 3600000;

/** Open longer than this, a pull request is stalled. */
export const STALLED_PR_HOURS = 24;

/** A sprint is at risk when its finished share is this many percentage points behind the time used. */
export const SPRINT_GAP_POINTS = 20;

/**
 * @typedef {'stalled_pr'|'blocked_ticket'|'sprint_at_risk'} RiskRule
 * @typedef {{ riskKey: string, rule: RiskRule, recordId: string, recordUrl: string|null, title: string,
 *   ownerName: string|null, figures: Record<string, any>, readAt: string }} Risk
 */

/** The same problem gets the same key in every run. The link tells records of two repositories apart. */
const risk = (rule, recordId, recordUrl, rest) => ({ riskKey: `${rule}:${recordUrl || recordId}`, rule, recordId, recordUrl: recordUrl || null, ...rest });

/** @param {object} pr from `openPullRequest` (domain/auditSignals.js) */
export function stalledPrRisk(pr, readAt) {
  if (!pr?.isStalled) return null;
  return risk('stalled_pr', pr.id, pr.url, {
    title: pr.title, ownerName: pr.author, readAt, figures: { hours_open: pr.waitHours, limit_hours: STALLED_PR_HOURS, why: pr.blockers.map((b) => b.text) },
  });
}

/** @param {object} ticket from `ticketSignal` (domain/auditSignals.js) */
export function blockedTicketRisk(ticket, readAt) {
  if (ticket?.kind !== 'BLOCKED') return null;
  return risk('blocked_ticket', ticket.key, ticket.url, { title: ticket.summary, ownerName: ticket.assignee, readAt, figures: { reasons: ticket.reasons } });
}

export const isDone = (issue) => issue.fields?.status?.statusCategory?.key === 'done';

/**
 * @param {object} sprint one sprint of `jiraClient.getActiveSprints`
 * @param {string} readAt
 * @param {string} [siteUrl]
 * @throws when Jira did not return every ticket, because the share would be wrong
 */
export function sprintRisk(sprint, readAt, siteUrl = '') {
  if (sprint.more) throw new Error(`Jira did not return every ticket of ${sprint.name}`);
  const [start, end, now] = [sprint.start_date, sprint.end_date, readAt].map((d) => new Date(d || NaN).getTime());
  const total = sprint.issues.length;
  if (total === 0 || !(end > start)) return null;
  const done = sprint.issues.filter(isDone).length;
  const timeUsedPct = Math.round(Math.min(1, Math.max(0, (now - start) / (end - start))) * 100);
  const donePct = Math.round((done / total) * 100);
  if (timeUsedPct - donePct < SPRINT_GAP_POINTS) return null;
  return risk('sprint_at_risk', `sprint ${sprint.id}`, siteUrl ? `${siteUrl.replace(/\/$/, '')}/issues/?jql=${encodeURIComponent(`sprint = ${sprint.id}`)}` : null, {
    title: sprint.name,
    ownerName: null,
    readAt,
    figures: { tickets_done: done, tickets_total: total, done_pct: donePct, time_used_pct: timeUsedPct, hours_left: Math.max(0, Math.round((end - now) / HOUR_MS)) },
  });
}

/** Says who holds more than half of the open tickets, or null. With fewer than 4 tickets that means little. */
export function unevenWork(openPerAssignee) {
  const total = Object.values(openPerAssignee).reduce((sum, n) => sum + n, 0);
  const [name, count] = Object.entries(openPerAssignee).sort((a, b) => b[1] - a[1])[0] || [];
  return total >= 4 && count > total / 2 ? `${name} holds ${count} of the ${total} open tickets` : null;
}

const RULES = {
  stalled_pr: { title: 'Stalled pull request', text: `Open for more than ${STALLED_PR_HOURS} hours` },
  blocked_ticket: { title: 'Blocked ticket', text: 'Blocked by its status, a flag or an unfinished ticket' },
  sprint_at_risk: { title: 'Sprint at risk', text: `Finished tickets ${SPRINT_GAP_POINTS} or more points behind the time used` },
};

/** One line on what is wrong, from the figures only. */
export function describeRisk({ rule, figures }) {
  if (rule === 'stalled_pr') return `Open for ${figures.hours_open} hours${figures.why.length ? `: it ${figures.why.join(' and ')}` : ''}.`;
  if (rule === 'blocked_ticket') return figures.reasons.join(' ');
  return `${figures.tickets_done} of ${figures.tickets_total} tickets are done (${figures.done_pct}%) with ${figures.time_used_pct}% of the time used.`;
}

/** A stored risk with its rule and figures in words, for the inbox. */
export const presentRisk = (stored) => ({ ...stored, ruleTitle: RULES[stored.rule].title, ruleText: RULES[stored.rule].text, description: describeRisk(stored) });

/** Slack reads &, < and > as markup: text from a record must not be able to mention a channel. */
const escapeSlack = (text) => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const slackLink = ({ url, id }) => (url ? `<${url}|${escapeSlack(id)}>` : escapeSlack(id));

/**
 * The Slack message the manager is asked to approve. Written by code, so every line comes from the
 * risk or from its checked finding.
 * @param {Risk & { finding: object }} found
 */
export function draftNudge({ rule, recordId, recordUrl, title, ownerName, figures, finding }) {
  return [
    `*${RULES[rule].title}:* ${slackLink({ url: recordUrl, id: recordId })} ${escapeSlack(title)}`,
    escapeSlack(describeRisk({ rule, figures })),
    ...(finding?.causeFound ? [`Likely cause: ${escapeSlack(finding.cause)} (${finding.records.map(slackLink).join(', ')})`] : []),
    `${ownerName ? `${escapeSlack(ownerName)}, ` : ''}${finding?.causeFound && finding.nextStep ? `suggested next step: ${escapeSlack(finding.nextStep)}` : 'what is needed to move this forward?'}`,
  ].join('\n');
}
