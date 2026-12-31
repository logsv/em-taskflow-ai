/**
 * What the audit reads out of live GitHub, Jira and Google Calendar records. Pure functions:
 * a signal that is not in the data is left out, never guessed.
 */
import { STALLED_PR_HOURS } from './risks.js';

const DAY_MS = 86400000;
const NOT_STARTED_DAYS = 7;
const OVERDUE_1ON1_DAYS = 14;
const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** Why an open pull request (GitHub GraphQL node) is not merged, most important reason first. */
export function prBlockers(pr) {
  if (!pr) return [];
  const blockers = [];
  const add = (key, text, action) => blockers.push({ key, text, action });
  const reviewStates = (pr.latestReviews?.nodes || []).map((r) => r?.state);
  const checks = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;

  if (pr.mergeable === 'CONFLICTING') add('conflict', 'has merge conflicts', `Resolve the conflicts with ${pr.baseRefName || 'the base branch'}.`);
  if (checks === 'FAILURE' || checks === 'ERROR') add('checks', 'has failing checks', 'Fix the failing checks.');
  if (pr.isDraft) {
    add('draft', 'is still a draft', 'Decide whether to finish the draft or close it.');
    return blockers;
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED' || reviewStates.includes('CHANGES_REQUESTED')) {
    add('changes_requested', 'has requested changes', 'Address the requested changes.');
  } else if (pr.reviewDecision === 'APPROVED' || reviewStates.includes('APPROVED')) {
    if (blockers.length === 0 && pr.mergeable === 'MERGEABLE' && checks !== 'PENDING' && checks !== 'EXPECTED') {
      add('ready', 'is approved', 'Merge it, or note why it is on hold.');
    }
  } else if (pr.reviewRequests?.totalCount === 0 && reviewStates.length === 0) {
    add('no_reviewer', 'has no reviewer', 'Assign a reviewer.');
  } else if (pr.reviewRequests?.totalCount > 0) {
    add('waiting_review', 'is waiting for review', 'Follow up with the requested reviewer.');
  }
  return blockers;
}

/**
 * One open pull request as the audit reports it.
 * @param {any} pr GitHub REST pull request or issue
 * @param {any} state its GraphQL node (merge, check and review state), when it was read
 */
export function openPullRequest(pr, state, now = Date.now()) {
  const created = pr.created_at ? new Date(pr.created_at).getTime() : now;
  const waitHours = Number(Math.max(1, (now - created) / 3600000).toFixed(1));
  return {
    id: `#${pr.number}`,
    title: pr.title,
    author: pr.user?.login || 'engineer',
    waitHours,
    isStalled: waitHours > STALLED_PR_HOURS,
    url: pr.html_url,
    blockers: prBlockers(state),
  };
}

/** Link to a Jira issue on its own site, or null when the site is not known. */
export function jiraIssueUrl(issue, siteUrl) {
  let base = siteUrl || '';
  if (!base && issue.self && !/^https:\/\/api\.atlassian\.com\//.test(issue.self)) {
    base = URL.canParse(issue.self) ? new URL(issue.self).origin : '';
  }
  return base ? `${base.replace(/\/$/, '')}/browse/${issue.key}` : null;
}

/** Whole days since a due day (YYYY-MM-DD) ended, or 0. Due today is not late. */
export const daysOverdue = (due, now = Date.now()) => (due ? Math.max(0, Math.ceil((now - new Date(`${due}T23:59:59.999Z`).getTime()) / DAY_MS)) : 0);
export const overdueText = (due, days) => `Due ${due}, ${days} day${days === 1 ? '' : 's'} ago, and not done.`;

/**
 * Attention an open Jira issue needs, or null. Blocked means a blocked status, a flag, or an
 * "is blocked by" link to an issue that is not done.
 */
export function ticketSignal(issue, { flaggedKeys = new Set(), siteUrl = '', now = Date.now() } = {}) {
  const f = issue?.fields || {};
  const category = f.status?.statusCategory?.key;
  if (!issue?.key || category === 'done') return null;
  const reasons = [];

  const blockedReasons = [];
  if (/\b(blocked|impeded|on hold)\b/i.test(f.status?.name || '')) blockedReasons.push(`its status is "${f.status.name}"`);
  if (flaggedKeys.has(issue.key)) blockedReasons.push('it is flagged');
  const blockers = (f.issuelinks || [])
    .filter((l) => lower(l.type?.inward) === 'is blocked by' && l.inwardIssue?.key && l.inwardIssue.fields?.status?.statusCategory?.key !== 'done')
    .map((l) => l.inwardIssue.key);
  if (blockers.length) blockedReasons.push(`it waits on ${blockers.join(', ')}`);
  if (blockedReasons.length) reasons.push(`Blocked: ${blockedReasons.join(' and ')}.`);

  const late = daysOverdue(f.duedate, now);
  if (late > 0) reasons.push(overdueText(f.duedate, late));

  const ageDays = Math.floor((now - new Date(f.created).getTime()) / DAY_MS);
  const notStarted = category === 'new' && /^(highest|high|critical|blocker)$/i.test(f.priority?.name || '') && ageDays >= NOT_STARTED_DAYS;
  if (notStarted) reasons.push(`${f.priority.name} priority, created ${ageDays} days ago and not started.`);

  if (reasons.length === 0) return null;
  return {
    key: issue.key,
    summary: f.summary || '',
    assignee: f.assignee?.displayName || null,
    kind: blockedReasons.length ? 'BLOCKED' : late > 0 ? 'OVERDUE' : 'NOT_STARTED',
    reasons,
    url: jiraIssueUrl(issue, siteUrl),
  };
}

/**
 * 1-on-1 cadence per roster member from calendar events. A 1-on-1 is a timed event with exactly
 * two people, the calendar owner and the member, that neither declined. Members without an email
 * cannot be matched, so they are left out rather than reported as overdue.
 */
export function oneOnOneCadence(events, members, { now = Date.now() } = {}) {
  const meetings = [];
  for (const e of events || []) {
    const people = (e.attendees || []).filter((a) => !a.resource);
    const other = people.find((a) => !a.self);
    if (e.status === 'cancelled' || !e.start?.dateTime || people.length !== 2 || !people.some((a) => a.self) || !other?.email) continue;
    if (people.some((a) => a.responseStatus === 'declined')) continue;
    meetings.push({ email: lower(other.email), at: new Date(e.start.dateTime).getTime() });
  }
  return members
    .map((member) => ({ member, emails: [member.email, member.gcalEmail, member.jiraEmail].map(lower).filter(Boolean) }))
    .filter(({ emails }) => emails.length > 0)
    .map(({ member, emails }) => {
      const at = meetings.filter((m) => emails.includes(m.email)).map((m) => m.at);
      const past = at.filter((t) => t <= now);
      const daysSince = past.length ? Math.floor((now - Math.max(...past)) / DAY_MS) : null;
      const upcoming = at.filter((t) => t > now);
      const booked = upcoming.length > 0;
      const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);
      return { member, lastAt: iso(Math.max(...past)), nextAt: iso(Math.min(...upcoming)), daysSince, booked, overdue: !booked && (daysSince === null || daysSince > OVERDUE_1ON1_DAYS) };
    });
}
