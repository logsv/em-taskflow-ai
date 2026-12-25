import { jiraIssueUrl, ticketSignal } from '../../domain/auditSignals.js';

const RANK = { BLOCKED: 0, OVERDUE: 1, NOT_STARTED: 2 };
/** Sort key: tickets that need attention first. */
export const urgency = (row) => RANK[row.kind] ?? 3;

/** The ticket fields the pages show, with why it needs attention (if it does). */
export function toTicketRow(issue, { flaggedKeys, siteUrl }) {
  const f = issue.fields || {};
  const signal = ticketSignal(issue, { flaggedKeys, siteUrl });
  return {
    key: issue.key,
    summary: f.summary || '',
    url: jiraIssueUrl(issue, siteUrl),
    state: f.status?.name || null,
    inProgress: f.status?.statusCategory?.key === 'indeterminate',
    dueDate: f.duedate || null,
    kind: signal?.kind || null,
    reasons: signal?.reasons || [],
  };
}
