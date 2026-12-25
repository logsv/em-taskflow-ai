/**
 * What the audit reads out of live GitHub and Jira records. Pure functions:
 * a signal that is not in the data is left out, never guessed.
 */
const DAY_MS = 86400000;
const NOT_STARTED_DAYS = 7;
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

/** Link to a Jira issue on its own site, or null when the site is not known. */
function jiraIssueUrl(issue, siteUrl) {
  let base = siteUrl || '';
  if (!base && issue.self && !/^https:\/\/api\.atlassian\.com\//.test(issue.self)) {
    base = URL.canParse(issue.self) ? new URL(issue.self).origin : '';
  }
  return base ? `${base.replace(/\/$/, '')}/browse/${issue.key}` : null;
}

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

  // Due today is not late: a ticket is overdue once its due day has ended.
  const daysOverdue = f.duedate ? Math.ceil((now - new Date(`${f.duedate}T23:59:59.999Z`).getTime()) / DAY_MS) : 0;
  if (daysOverdue > 0) reasons.push(`Due ${f.duedate}, ${daysOverdue} day${daysOverdue === 1 ? '' : 's'} ago, and not done.`);

  const ageDays = Math.floor((now - new Date(f.created).getTime()) / DAY_MS);
  const notStarted = category === 'new' && /^(highest|high|critical|blocker)$/i.test(f.priority?.name || '') && ageDays >= NOT_STARTED_DAYS;
  if (notStarted) reasons.push(`${f.priority.name} priority, created ${ageDays} days ago and not started.`);

  if (reasons.length === 0) return null;
  return {
    key: issue.key,
    summary: f.summary || '',
    assignee: f.assignee?.displayName || null,
    kind: blockedReasons.length ? 'BLOCKED' : daysOverdue > 0 ? 'OVERDUE' : 'NOT_STARTED',
    reasons,
    url: jiraIssueUrl(issue, siteUrl),
  };
}
