/**
 * What needs care in a Jira space. Fixed rules counted in code over every open record that was
 * read; the model only picks which of the found records to name first. No score.
 */
import { daysOverdue, jiraIssueUrl, overdueText } from './auditSignals.js';

const DAY_MS = 86400000;

/** An open ticket not updated for this many days is out of date. */
export const STALE_TICKET_DAYS = 30;

const MAX_LISTED = 20;
const MAX_PICKED_FROM = 12;

const JIRA_RULES = [
  { key: 'overdue', label: 'Overdue', rule: 'The due date has passed' },
  { key: 'no_assignee', label: 'No assignee', rule: 'Nobody is assigned' },
  { key: 'no_estimate', label: 'No estimate', rule: 'No story points and no time estimate. Epics and subtasks are not counted' },
  { key: 'stale', label: 'Not updated', rule: `No update for ${STALE_TICKET_DAYS} days or more` },
];

/**
 * @typedef {{ id: string, label: string, url: string|null, facts: object, checks: Record<string, string|null> }} Checked
 *   checks: for each rule that could be applied, what is wrong or null. A rule that is absent was not checked.
 */

/** @param {Checked[]} rows */
const countRules = (rules, rows) => rules.map(({ key, ...rule }) => {
  const able = rows.filter((r) => key in r.checks);
  const found = able.filter((r) => r.checks[key]);
  return {
    key,
    ...rule,
    // Records exist but none could be checked for this: that is not zero.
    count: rows.length > 0 && able.length === 0 ? null : found.length,
    checked: able.length,
    items: found.slice(0, MAX_LISTED).map(({ label, url }) => ({ label, url })),
  };
});

const problemsOf = (row) => Object.values(row.checks).filter(Boolean);

/** The records the model picks from, the most urgent first. */
const worst = (rows, urgency) => rows.filter((r) => problemsOf(r).length > 0)
  .sort((a, b) => urgency(a) - urgency(b) || problemsOf(b).length - problemsOf(a).length)
  .slice(0, MAX_PICKED_FROM)
  .map(({ id, label, url, facts, checks }) => ({ id, label, url, facts: { ...facts, problems: Object.values(checks).filter(Boolean) }, links: [] }));

const daysSince = (iso, now) => Math.floor((now - new Date(iso).getTime()) / DAY_MS);
const isHigh = (priority) => /^(highest|high|critical|blocker)$/i.test(priority || '');

/**
 * @param {{ issues: any[], estimated: Set<string>|null, siteUrl?: string }} read every open issue; estimated: null when it is not known
 * @returns {{ checked: number, problems: object[], records: object[] }} records: what the playbook picks from
 */
export function jiraHealth({ issues, estimated, siteUrl = '' }, now = Date.now()) {
  const rows = issues.map((issue) => {
    const f = issue.fields || {};
    const late = daysOverdue(f.duedate, now);
    const idle = f.updated ? daysSince(f.updated, now) : null;
    const isPlanned = !f.issuetype?.subtask && !(f.issuetype?.hierarchyLevel > 0) && !/^epic$/i.test(f.issuetype?.name || '');
    return {
      id: issue.key,
      label: `${issue.key} ${f.summary || ''}`.trim(),
      url: jiraIssueUrl(issue, siteUrl),
      facts: { title: f.summary || null, status: f.status?.name || null, priority: f.priority?.name || null },
      checks: {
        overdue: late > 0 ? overdueText(f.duedate, late) : null,
        no_assignee: f.assignee ? null : 'Nobody is assigned.',
        ...(estimated && isPlanned ? { no_estimate: estimated.has(issue.key) ? null : 'It has no estimate.' } : {}),
        ...(idle === null ? {} : { stale: idle >= STALE_TICKET_DAYS ? `Not updated for ${idle} days.` : null }),
      },
    };
  });
  const urgency = (r) => (r.checks.overdue ? 0 : 2) + (isHigh(r.facts.priority) ? 0 : 1);
  return { checked: rows.length, problems: countRules(JIRA_RULES, rows), records: worst(rows, urgency) };
}
