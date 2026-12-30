/**
 * "My Day": what needs the signed-in owner today, one live source at a time, so a slow or broken
 * source never holds back the others. Nothing is stored. A source that is not connected or does
 * not answer says so; it is never shown as an empty list.
 */
import databaseService from '../../db/postgres.js';
import identityService from '../../services/identityService.js';
import settingsService from '../../services/settingsService.js';
import { githubClient } from '../../integrations/clients/GitHubClient.js';
import { jiraClient } from '../../integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../integrations/clients/GoogleCalendarClient.js';
import { notionClient } from '../../integrations/clients/NotionClient.js';
import { toEventSummary } from '../../mcp/google.js';
import { isMyMeeting, notionTitle, parseTodos, pickTodoPage, pullRequestsForMe } from '../../domain/myDay.js';
import { toTicketRow, urgency } from './ticketRow.js';
import { AppError } from '../../core/errors.js';
import { recordHandledError, swallow } from '../../core/safe.js';

const NOT_CONNECTED = { status: 'not_connected', items: [] };
const SHOWN = 10;
const MAX_DAY_MS = 26 * 3600000; // a calendar day is at most 25 hours, when clocks go back

/** The owner's calendar day. The browser sends it, because only it knows the owner's time zone. */
export function parseDay({ start, end } = {}) {
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!(to > from) || to - from > MAX_DAY_MS) {
    throw new AppError('VALIDATION', 'start and end must be ISO times that span one day.');
  }
  return { start: new Date(from).toISOString(), end: new Date(to).toISOString() };
}

async function meetings(query) {
  const day = parseDay(query);
  const { apiKey } = await googleCalendarClient.resolveCredentials();
  if (!apiKey) return NOT_CONNECTED;
  const events = await googleCalendarClient.getEvents(undefined, { timeMin: day.start, timeMax: day.end, maxResults: 100 });
  return {
    items: events.filter(isMyMeeting).map((e) => {
      const { id, summary, start, end, htmlLink, attendees, my_response: myResponse } = toEventSummary(e);
      return { id, summary, start, end, url: htmlLink || null, allDay: !e.start?.dateTime, people: attendees.length, myResponse: myResponse || null };
    }),
  };
}

async function pullRequests() {
  const { authHeader, owner, repo } = await githubClient.resolveCredentials();
  if (!authHeader || !owner || !repo) return NOT_CONNECTED;
  const [pulls, states, me] = await Promise.all([
    githubClient.getPullRequests({ state: 'open', perPage: 100 }),
    githubClient.getOpenPrStates().catch(swallow('application.today.openPrStates', null)),
    identityService.getOwnerMember(),
  ]);
  return {
    items: pullRequestsForMe(pulls, states || new Map(), me?.githubUsername),
    // Without review and merge states a stuck pull request cannot be recognised, so say so.
    note: states ? null : 'GitHub did not return merge and review states, so stuck pull requests may be missing.',
  };
}

async function tickets() {
  if (!(await jiraClient.isReadable())) return NOT_CONNECTED;
  const { issues, flaggedKeys, flagsRead, siteUrl, more, partialReason } = await jiraClient.searchOpenIssues('assignee = currentUser()');
  const rows = issues.map((issue) => toTicketRow(issue, { flaggedKeys, siteUrl })).sort((x, y) => urgency(x) - urgency(y));
  const note = [
    partialReason === 'page_failed' ? 'Jira stopped answering partway, so some tickets are missing.' : null,
    flagsRead ? null : 'Jira did not say which tickets are flagged, so blocked ones may not be marked.',
  ].filter(Boolean).join(' ') || null;
  return { items: rows.slice(0, SHOWN), total: rows.length, more, note };
}

async function todos() {
  if (!(await notionClient.isReadable())) return NOT_CONNECTED;
  const { results } = await notionClient.search('Todo', { pageSize: 50 });
  const page = pickTodoPage(results);
  if (!page) return { items: [], page: null };
  const content = await notionClient.getPageContent(page.id, { allBlocks: true });
  const all = parseTodos(content?.blocks);
  return {
    items: all.filter((t) => !t.done),
    done: all.filter((t) => t.done).length,
    page: { title: notionTitle(page), url: page.url || content?.url || null, editedAt: page.last_edited_time || null },
  };
}

async function actions() {
  const [pending, inProgress] = await Promise.all(['PENDING', 'IN_PROGRESS']
    .map((status) => databaseService.listActionItems({ status, limit: 100 })));
  const rank = { CRITICAL: 0, WARNING: 1 };
  const open = [...inProgress, ...pending].sort((a, b) => (rank[a.severity] ?? 2) - (rank[b.severity] ?? 2));
  return {
    items: open.slice(0, 5).map(({ id, title, severity, status, assigneeName, suggestedAction }) => ({ id, title, severity, status, assigneeName, suggestedAction })),
    total: open.length,
  };
}

const SOURCES = { meetings, 'pull-requests': pullRequests, tickets, todos, actions };

/** Read one source: `status` is ok, not_connected or unavailable. */
export async function readToday(source, query = {}) {
  if (!Object.hasOwn(SOURCES, source)) throw new AppError('NOT_FOUND', `Unknown source. Use one of: ${Object.keys(SOURCES).join(', ')}.`);
  try {
    await settingsService.initialize();
    return { source, status: 'ok', ...(await SOURCES[source](query)) };
  } catch (err) {
    if (err instanceof AppError && err.code === 'VALIDATION') throw err;
    recordHandledError(`application.today.${source}`, err);
    return { source, status: 'unavailable', items: [] };
  }
}
