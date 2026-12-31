/**
 * One roster member's open work and 1-on-1s, read live, for the person page and 1-on-1 prep.
 * Each source reports its own status, so an unread source is never shown as "nothing open".
 */
import databaseService from '../../db/postgres.js';
import identityService from '../../services/identityService.js';
import settingsService from '../../services/settingsService.js';
import { githubClient } from '../../integrations/clients/GitHubClient.js';
import { jiraClient } from '../../integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../integrations/clients/GoogleCalendarClient.js';
import { jiraIssueUrl, oneOnOneCadence } from '../../domain/auditSignals.js';
import { pullRequestsForMe } from '../../domain/myDay.js';
import { buildAgenda } from '../../domain/oneOnOnePrep.js';
import { toTicketRow, urgency } from '../today/ticketRow.js';
import { AppError } from '../../core/errors.js';
import { recordHandledError, swallow } from '../../core/safe.js';

const DAY_MS = 86400000;
const DAYS_BACK = 45;
const DAYS_AHEAD = 14;
const EVENT_LIMIT = 2500; // far more than a calendar holds in this window

const NOT_CONNECTED = { status: 'not_connected', items: [] };
/** The roster does not say who this person is in that tool. */
const NOT_LINKED = { status: 'not_linked', items: [] };
const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

async function pullRequests(member) {
  if (!member.githubUsername) return NOT_LINKED;
  const { authHeader, owner, repo } = await githubClient.resolveCredentials();
  if (!authHeader || !owner || !repo) return NOT_CONNECTED;
  const [pulls, states] = await Promise.all([
    githubClient.getPullRequests({ state: 'open', perPage: 100 }),
    githubClient.getOpenPrStates().catch(swallow('application.people.openPrStates', new Map())),
  ]);
  const theirs = pulls.filter((p) => lower(p.user?.login) === lower(member.githubUsername));
  return { items: pullRequestsForMe(theirs, states, member.githubUsername) };
}

const jiraAssignee = (member) => member.jiraAccountId || member.jiraEmail || member.email;

async function tickets(member) {
  const assignee = jiraAssignee(member);
  if (!assignee) return NOT_LINKED;
  if (!(await jiraClient.isReadable())) return NOT_CONNECTED;
  const { issues, flaggedKeys, siteUrl, more } = await jiraClient.searchOpenIssues(`assignee = ${JSON.stringify(assignee)}`);
  const rows = issues.map((issue) => toTicketRow(issue, { flaggedKeys, siteUrl }));
  return { items: rows.sort((a, b) => urgency(a) - urgency(b)), more };
}

/** Tickets this person holds that were finished since `since` (ISO time). */
async function finishedTickets(member, since) {
  const assignee = jiraAssignee(member);
  if (!assignee) return NOT_LINKED;
  if (!(await jiraClient.isReadable())) return NOT_CONNECTED;
  const { issues, more } = await jiraClient.searchAll(`assignee = ${JSON.stringify(assignee)} AND statusCategory = Done AND statusCategoryChangedDate >= "${since.slice(0, 10)}" ORDER BY updated DESC`);
  const siteUrl = jiraClient.getCredentials().url;
  return { items: issues.map((issue) => ({ key: issue.key, title: issue.fields?.summary || '', url: jiraIssueUrl(issue, siteUrl) })), more };
}

/** Their pull requests merged since `since`, into any branch. */
async function mergedPullRequests(member, since) {
  if (!member.githubUsername) return NOT_LINKED;
  const { authHeader, owner, repo } = await githubClient.resolveCredentials();
  if (!authHeader || !owner || !repo) return NOT_CONNECTED;
  const found = await githubClient.searchIssues(`is:pr is:merged author:${member.githubUsername} merged:>=${since.slice(0, 10)}`, { perPage: 100 });
  if (found.incomplete_results) throw new Error('GitHub did not finish the search');
  return { items: found.items.map((p) => ({ number: p.number, title: p.title, url: p.html_url })), more: found.total_count > found.items.length };
}

async function oneOnOnes(member) {
  if (!member.email && !member.gcalEmail) return NOT_LINKED;
  const { apiKey } = await googleCalendarClient.resolveCredentials();
  if (!apiKey) return NOT_CONNECTED;
  const at = (days) => new Date(Date.now() + days * DAY_MS).toISOString();
  const events = await googleCalendarClient.getEvents(undefined, { timeMin: at(-DAYS_BACK), timeMax: at(DAYS_AHEAD), maxResults: EVENT_LIMIT });
  // A cut-off list cannot show that a 1-on-1 is missing.
  if (events.length >= EVENT_LIMIT) throw new Error('Too many calendar events to read');
  const [cadence] = oneOnOneCadence(events, [member]);
  return { lastAt: cadence.lastAt, nextAt: cadence.nextAt, daysBack: DAYS_BACK, daysAhead: DAYS_AHEAD };
}

async function actions(member) {
  const lists = await Promise.all(['PENDING', 'IN_PROGRESS']
    .map((status) => databaseService.listActionItems({ status, limit: 200 })));
  const names = [member.displayName, member.githubUsername, ...(member.aliases || [])].map(lower).filter(Boolean);
  const emails = [member.email, member.jiraEmail, member.gcalEmail].map(lower).filter(Boolean);
  return {
    items: lists.flat()
      .filter((a) => names.includes(lower(a.assigneeName)) || emails.includes(lower(a.assigneeEmail)))
      .map(({ id, title, severity, status, suggestedAction, externalReference }) => ({ id, title, severity, status, suggestedAction, url: externalReference?.url || null })),
  };
}

async function read(name, reader, member, since) {
  try {
    return { status: 'ok', ...(await reader(member, since)) };
  } catch (err) {
    recordHandledError(`application.people.${name}`, err);
    return { status: 'unavailable', items: [] };
  }
}

/** The roster member with this id. Throws NOT_FOUND when there is none. */
export async function findMember(id) {
  await settingsService.initialize();
  const member = (await identityService.getAllMembers()).find((m) => m.id === id);
  if (!member) throw new AppError('NOT_FOUND', 'This person is not on the team roster.');
  return member;
}

/** Everything the person page shows. Throws NOT_FOUND when the id is not on the roster. */
export async function readPerson(id) {
  const member = await findMember(id);
  const owner = await identityService.getOwnerMember();
  const isOwner = owner?.id === member.id;
  const [prs, jira, meetings, open] = await Promise.all([
    read('pullRequests', pullRequests, member),
    read('tickets', tickets, member),
    isOwner ? { status: 'self' } : read('oneOnOnes', oneOnOnes, member),
    read('actions', actions, member),
  ]);
  return {
    person: { id: member.id, displayName: member.displayName, currentLevel: member.currentLevel || null, targetLevel: member.targetLevel || null, isOwner },
    pullRequests: prs,
    tickets: jira,
    oneOnOnes: meetings,
    actions: open,
    agenda: buildAgenda({ tickets: jira.items, pullRequests: prs.items, actions: open.items }),
  };
}

/** What this person finished since `since`, per source. */
export async function readFinished(member, since) {
  const [tickets, pullRequests] = await Promise.all([
    read('finishedTickets', finishedTickets, member, since),
    read('mergedPullRequests', mergedPullRequests, member, since),
  ]);
  return { tickets, pullRequests };
}
