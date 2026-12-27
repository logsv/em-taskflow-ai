/**
 * Live reads of the records behind a risk: straight from GitHub and Jira, never from the 5-minute
 * copy (ADR-016). A read that fails throws, so it is never taken for a solved problem.
 */
import { githubClient } from '../integrations/clients/GitHubClient.js';
import { jiraClient } from '../integrations/clients/JiraClient.js';
import { openPullRequest, ticketSignal, jiraIssueUrl } from '../domain/auditSignals.js';
import { blockedTicketRisk, isDone, sprintRisk, stalledPrRisk, unevenWork } from '../domain/risks.js';

const TICKET_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const MAX_TEXT = 400;
const MAX_LISTED = 8;

const ticketKeys = (...texts) => [...new Set(texts.join(' ').match(TICKET_KEY) || [])];

/** Plain text of a Jira description: a string, or Atlassian's document format. */
function plainText(node) {
  if (typeof node === 'string') return node;
  return node?.text || (node?.content || []).map(plainText).join(' ');
}

const shorten = (text) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT)}…` : clean || null;
};

async function readPullRequest(id) {
  const number = Number(id.replace('#', ''));
  const pr = await githubClient.getIssue(number);
  if (!pr) throw new Error('GitHub is not connected');
  if (pr.state !== 'open') return { risk: null, record: { id, url: pr.html_url, facts: { title: pr.title, state: pr.pull_request?.merged_at ? 'merged' : 'closed' }, links: [] } };
  const readAt = new Date().toISOString();
  const open = openPullRequest(pr, (await githubClient.getOpenPrStates()).get(number));
  return {
    risk: stalledPrRisk(open, readAt),
    record: {
      id,
      url: pr.html_url,
      facts: { title: pr.title, state: 'open', author: open.author, hours_open: open.waitHours, why_not_merged: open.blockers.map((b) => b.text), description: shorten(pr.body) },
      links: ticketKeys(pr.title, pr.body),
    },
  };
}

/** What a Jira ticket says about itself, for the investigation. */
function ticketFacts(issue, signal) {
  const f = issue.fields || {};
  return {
    title: f.summary, status: f.status?.name, assignee: f.assignee?.displayName || 'nobody', priority: f.priority?.name || null, due: f.duedate || null,
    last_updated: f.updated || null, problems: signal?.reasons || [], description: shorten(plainText(f.description)),
  };
}

const blockerKeys = (issue) => (issue.fields?.issuelinks || [])
  .filter((l) => /^is blocked by$/i.test(l.type?.inward || '') && l.inwardIssue?.key).map((l) => l.inwardIssue.key);

async function readTicket(key) {
  const { issues: [issue], flaggedKeys, flagsRead, siteUrl } = await jiraClient.searchOpenIssues(`key = ${key}`);
  if (!issue) {
    // Not open: done, or no longer visible to this app. Only a ticket that Jira shows as done is solved.
    const { issues: [closed] } = await jiraClient.searchJql(`key = ${key}`, { maxResults: 1 });
    if (!closed || !isDone(closed)) throw new Error(`Jira does not show ${key} to this app`);
    return { risk: null, record: { id: key, url: jiraIssueUrl(closed, siteUrl), facts: { title: closed.fields.summary, state: 'done' }, links: [] } };
  }
  const signal = ticketSignal(issue, { flaggedKeys, siteUrl });
  const risk = blockedTicketRisk(signal, new Date().toISOString());
  if (!risk && !flagsRead) throw new Error(`Jira did not say whether ${key} is flagged`);
  return { risk, record: { id: key, url: jiraIssueUrl(issue, siteUrl), facts: ticketFacts(issue, signal), links: blockerKeys(issue) } };
}

/** The active sprints. Throws when Jira cannot say which board to read. */
export async function readActiveSprints() {
  if (!(await jiraClient.isReadable())) throw new Error('Jira is not connected');
  const { sprints, boards } = await jiraClient.getActiveSprints();
  if (boards?.length > 1) throw new Error(`Several boards can have sprints: ${boards.join(', ')}`);
  return { sprints, siteUrl: jiraClient.getCredentials().url || '', readAt: new Date().toISOString() };
}

async function readSprint(id) {
  const { sprints, siteUrl, readAt } = await readActiveSprints();
  const sprint = sprints.find((s) => `sprint ${s.id}` === id);
  if (!sprint) return { risk: null, record: { id, url: null, facts: { state: 'ended' }, links: [] } };
  const risk = sprintRisk(sprint, readAt, siteUrl);
  const { issues, flaggedKeys } = await jiraClient.searchOpenIssues(`sprint = ${sprint.id}`);
  const open = issues.map((issue) => ({ issue, signal: ticketSignal(issue, { flaggedKeys, siteUrl }) }));
  const troubled = open.filter((o) => o.signal);
  const perAssignee = {};
  for (const { issue } of open) {
    const name = issue.fields?.assignee?.displayName || 'nobody';
    perAssignee[name] = (perAssignee[name] || 0) + 1;
  }
  return {
    risk,
    record: {
      id,
      url: risk?.recordUrl || null,
      facts: {
        name: sprint.name, ends: sprint.end_date, tickets_done: sprint.issues.filter(isDone).length, tickets_total: sprint.issues.length,
        open_tickets: open.length, not_started: open.filter(({ issue }) => issue.fields?.status?.statusCategory?.key === 'new').length,
        open_tickets_per_assignee: perAssignee, uneven_work: unevenWork(perAssignee),
        tickets_with_problems: troubled.slice(0, MAX_LISTED).map(({ issue, signal }) => ({ ticket: issue.key, title: issue.fields?.summary, problems: signal.reasons })),
      },
      links: troubled.slice(0, MAX_LISTED).map(({ issue }) => issue.key),
    },
  };
}

/**
 * Read one record live.
 * @param {string} id `#7` (pull request), `ENG-12` (ticket) or `sprint 68`
 * @returns {Promise<{ risk: import('../domain/risks.js').Risk|null, record: { id: string, url: string|null, facts: object, links: string[] } }>}
 *   risk: null when the record no longer has the problem; links: records it points to
 */
export async function readRecord(id) {
  if (id.startsWith('#')) return readPullRequest(id);
  return id.startsWith('sprint ') ? readSprint(id) : readTicket(id);
}
