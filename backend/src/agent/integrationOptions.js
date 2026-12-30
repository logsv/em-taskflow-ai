/**
 * The search options each integration agent chooses from, and the code that turns a choice into the
 * search. The model decides what is wanted (issues or pull requests, open or merged, whose, how
 * recent); it never writes GitHub, JQL or date syntax. People come from the team roster only.
 *
 * build(options) returns { args } for the read tool (or { tool, args } for another allowed read), or { ask } with what to ask the user.
 * Keep an option only if `node evaluation/evaluators/integration-options-eval.js` shows the local
 * model fills it correctly.
 */
import { z } from 'zod';
import identityService from '../services/identityService.js';
import { whichEngineerQuestion } from './baseAgent.js';
import { UNASSIGNED } from '../cache/recordStore.js';

const person = z.string().optional().describe('Whose work. Always "me" when the request says I, me or my ("What did I finish?"); otherwise the name as written, if it names one, or "nobody" for unassigned work');
const withinDays = z.number().int().positive().optional().describe('Only when the request gives a time span: number of days back, e.g. 7 for the last week');
const text = z.string().optional().describe('Topic words to look for. Leave out words the other fields already cover');

const isSelf = (name) => /^(me|my|myself|mine|i)$/i.test(name.trim());
const isNobody = (name) => /^(nobody|no[ -]?one|none|unassigned)$/i.test(name.trim());

/** The account of a named roster member in one tool, or what to ask. Nothing outside the roster is searched. */
async function accountOf(name, tool) {
  if (isSelf(name)) {
    const owner = await identityService.getOwnerMember();
    if (!owner) return { ask: 'Your own profile is not in the team roster. Add it in Admin → Team, or name the person.' };
    return account(owner, tool);
  }
  const found = await identityService.findMemberCandidates(name);
  if (found.length > 1) return { ask: `More than one person matches "${name}": ${found.map((m) => m.displayName).join(', ')}. Which one?` };
  return found.length === 1 ? account(found[0], tool) : { ask: await whichEngineerQuestion(name) };
}

function account(member, tool) {
  const id = {
    github: member.githubUsername,
    jira: member.jiraAccountId || member.jiraEmail || member.email,
    calendar: member.gcalEmail || member.email,
    notion: member.displayName,
  }[tool];
  return id ? { id } : { ask: `${member.displayName} has no ${tool} account in Admin → Team. Add it there first.` };
}

const ASKS_FOR_MY_REVIEW = /\bmy review\b|\breview(?:ed)? (?:from|by) me\b/i;
const ASKS_ABOUT_SELF = /\b(?:did|have|had|am|was) I\b/i;

/**
 * "What did I merge?" is about the user. The model sometimes leaves the person out, which would show
 * everyone's work as theirs, so the question itself decides. "Waiting for my review" is read here too:
 * offered as a field, the model filled it with "me" for other people's reviews.
 */
export function withSelf(options, question, integration = 'github') {
  if (integration === 'github' && options.type !== 'issue' && !options.issue_number && ASKS_FOR_MY_REVIEW.test(String(question || ''))) {
    const { person: _author, ...rest } = options;
    return { ...rest, reviewer: 'me' };
  }
  const isSearch = !options.issue_number && !options.issue_key && (integration !== 'notion' || options.tasks);
  return isSearch && !options.person && ASKS_ABOUT_SELF.test(String(question || '')) ? { ...options, person: 'me' } : options;
}

const NAMES_TASK_TYPE = /\btype\b/i;
const ASKS_FOR_TICKETS = /\b(?:list|show|find|give|which|what)\b.*\b(?:tickets|issues|bugs|tasks|stories|epics)\b/i;
const ACTIVE_SPRINT = /^(?:active|current|open|this|ongoing)/i;

/** What a question says about reviews, in GitHub's words. */
const REVIEW_STATES = [
  ['changes_requested', /\bneed(?:s|ing)? (?:changes|work)\b|\bchanges (?:were |are )?requested\b|\brequested changes\b/i],
  ['approved', /(?<!(?:\bnot|n't) (?:\w+ )?)\bapproved\b/i],
  ['required', /\b(?:waiting|waits?) for (?:a |the )?review\b|\bnot (?:yet )?reviewed\b/i],
];
const ASKS_FOR_BLOCKED = /(?<!(?:\bnot|n't) (?:\w+ )?)\bblocked\b/i;

/**
 * Corrects choices the model gets wrong but the question settles. "Open tasks" means all open work, not
 * Jira's type Task, which would leave out stories and bugs without a word. "Show the tickets in the
 * current sprint" is a search, not a sprint report. "Open tickets that are blocked" are the blocked ones.
 */
export function fitToQuestion(options, question, integration) {
  const fitted = { ...options };
  const text = String(question || '');
  if (integration === 'github' && fitted.type !== 'issue' && !fitted.review) {
    const [review] = REVIEW_STATES.find(([, words]) => words.test(text)) || [];
    if (review) fitted.review = review;
  }
  if (integration === 'jira') {
    if (fitted.status === 'open' && ASKS_FOR_BLOCKED.test(text)) fitted.status = 'blocked';
    if (fitted.issue_type === 'Task' && !NAMES_TASK_TYPE.test(text)) delete fitted.issue_type;
    // A report has no filters, so a call that also fills one wants tickets.
    const filters = Object.keys(fitted).some((k) => !['sprint_id', 'current_sprint'].includes(k));
    if (ACTIVE_SPRINT.test(fitted.sprint_id || '') && (filters || ASKS_FOR_TICKETS.test(text))) {
      delete fitted.sprint_id;
      fitted.current_sprint = true;
    }
  }
  return withSelf(fitted, question, integration);
}

const daysAgo = (days, now) => new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);

const github = {
  // `person` comes first: further down, the model skipped it for "What did I merge?".
  shape: {
    person,
    type: z.enum(['issue', 'pull_request', 'release', 'deployment']).optional().describe('What to search for'),
    state: z.enum(['open', 'closed', 'merged', 'all']).optional().describe('merged is for pull requests only'),
    review: z.enum(['required', 'approved', 'changes_requested']).optional().describe('Pull requests by review status; required = still waiting for a review'),
    label: z.string().optional().describe('Only when the request names a label'),
    text,
    within_days: withinDays,
  },
  async build(o, now = new Date()) {
    const type = o.type || (o.review || o.reviewer || o.state === 'merged' ? 'pull_request' : null);
    if (!type) return { ask: 'type is required: issue, pull_request, release or deployment.' };
    if (type === 'release' || type === 'deployment') {
      const window = !o.within_days || (o.within_days > 7 && o.within_days <= 31) ? '30d' : o.within_days <= 7 ? '7d' : '90d';
      return { tool: 'get_dora_events', args: { time_window: window } };
    }
    const isPr = type === 'pull_request';
    const parts = [isPr ? 'is:pr' : 'is:issue'];
    if (o.state === 'merged' && isPr) parts.push('is:merged');
    else if (o.state === 'open') parts.push('is:open');
    else if (o.state === 'closed' || o.state === 'merged') parts.push('is:closed');
    if (o.review && isPr && !o.reviewer) parts.push(`review:${o.review}`);
    if (o.label) parts.push(`label:"${o.label.replace(/"/g, '')}"`);
    if (o.reviewer && isPr) {
      const who = await accountOf(o.reviewer, 'github');
      if (who.ask) return who;
      parts.push(`review-requested:${who.id}`);
    }
    // A pull request always has an author, so "nobody" is no condition there.
    if (o.person && isNobody(o.person)) parts.push(...(isPr ? [] : ['no:assignee']));
    else if (o.person) {
      const who = await accountOf(o.person, 'github');
      if (who.ask) return who;
      parts.push(`${isPr ? 'author' : 'assignee'}:${who.id}`);
    }
    if (o.within_days) {
      const date = o.state === 'merged' && isPr ? 'merged' : o.state === 'closed' ? 'closed' : 'updated';
      parts.push(`${date}:>=${daysAgo(o.within_days, now)}`);
    }
    // Topic words only: a qualifier typed as text must not change what is searched.
    if (o.text) parts.push(o.text.replace(/[":]/g, ' ').replace(/\s+/g, ' ').trim());
    return { args: { query: parts.join(' '), full: true } };
  },
};

const JIRA_STATUS = {
  open: 'statusCategory != Done',
  to_do: 'statusCategory = "To Do"',
  in_progress: 'statusCategory = "In Progress"',
  blocked: 'status = Blocked',
  done: 'statusCategory = Done',
};
const quoted = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const jira = {
  shape: {
    status: z.enum(['open', 'to_do', 'in_progress', 'blocked', 'done']).optional().describe('open = anything not done; done = finished, completed or closed'),
    issue_type: z.enum(['Bug', 'Task', 'Story', 'Epic', 'Incident']).optional().describe('Only when the request names a type; "tickets" or "issues" is not a type'),
    priority: z.enum(['Highest', 'High', 'Medium', 'Low', 'Lowest']).optional().describe('The priority the request names: "high priority" is High, not Highest'),
    overdue: z.boolean().optional().describe('true for tickets past their due date'),
    due_within_days: z.number().int().positive().optional().describe('Only for tickets due soon: days ahead, e.g. 7 for due this week'),
    current_sprint: z.boolean().optional().describe('true for tickets in the current sprint'),
    person,
    text,
    within_days: withinDays,
  },
  async build(o) {
    const parts = [];
    if (o.status) parts.push(JIRA_STATUS[o.status]);
    if (o.issue_type) parts.push(`issuetype = ${o.issue_type}`);
    if (o.priority) parts.push(`priority = ${o.priority}`);
    if (o.overdue) parts.push('duedate < startOfDay()', ...(o.status ? [] : [JIRA_STATUS.open]));
    if (o.due_within_days) parts.push('duedate >= startOfDay()', `duedate <= ${o.due_within_days}d`);
    if (o.current_sprint) parts.push('sprint in openSprints()');
    if (o.person && isNobody(o.person)) parts.push('assignee is EMPTY');
    else if (o.person) {
      const who = await accountOf(o.person, 'jira');
      if (who.ask) return who;
      parts.push(`assignee = ${quoted(who.id)}`);
    }
    if (o.text) parts.push(`text ~ ${quoted(o.text)}`);
    if (o.within_days) parts.push(`${o.status === 'done' ? 'resolved' : 'updated'} >= -${o.within_days}d`);
    if (parts.length === 0) return { ask: 'Say which tickets: a status, person, type or topic.' };
    const args = { jql: `${parts.join(' AND ')} ORDER BY updated DESC`, max_results: 50, full: true };
    // Open work is answered from one kept set, so follow-up questions need no new search. The rest needs
    // Jira itself: whose account it is, words in descriptions, sprints and dates of change.
    const isOpenWork = o.status !== 'done' && (o.status || o.overdue);
    if (!isOpenWork || o.person || o.text || o.current_sprint || o.within_days) return { args };
    return { args: { ...args, open_filter: {
      ...(['to_do', 'in_progress'].includes(o.status) ? { status_group: o.status } : {}),
      ...(o.status === 'blocked' ? { status: 'Blocked' } : {}),
      ...(o.issue_type ? { type: o.issue_type } : {}),
      ...(o.priority ? { priority: o.priority } : {}),
      ...(o.overdue ? { overdue: true } : {}),
      ...(o.due_within_days ? { due_within_days: o.due_within_days } : {}),
    } } };
  },
};

const notion = {
  shape: {
    text,
    within_days: withinDays,
    tasks: z.boolean().optional().describe('true to list open tasks, issues, tickets or to-dos. Never when the request says page, document, note or database: fill text for those'),
    overdue: z.boolean().optional().describe('true for tasks past their due date'),
    due_within_days: z.number().int().positive().optional().describe('Only for tasks due soon: days ahead, e.g. 7 for due this week'),
    priority: z.enum(['High', 'Medium', 'Low']).optional().describe('Only for tasks: the priority the request names'),
    person: z.string().optional().describe('Only for tasks: whose they are. "me" when the request says I, me or my; otherwise the name as written, or "nobody" for unassigned tasks'),
  },
  async build(o) {
    if (o.tasks || o.overdue || o.due_within_days || o.priority || (o.person && !o.text && !o.within_days)) {
      const args = { ...(o.overdue ? { overdue: true } : {}), ...(o.due_within_days ? { due_within_days: o.due_within_days } : {}), ...(o.priority ? { priority: o.priority } : {}) };
      if (!o.person) return { tool: 'notion_list_tasks', args };
      if (isNobody(o.person)) return { tool: 'notion_list_tasks', args: { ...args, assignee: UNASSIGNED } };
      const who = await accountOf(o.person, 'notion');
      // The user's own tasks are listed even when nothing says which ones those are; the tool says so.
      if (isSelf(o.person)) return { tool: 'notion_list_tasks', args: { ...args, mine: true, ...(who.id ? { assignee: who.id } : {}) } };
      return who.ask ? who : { tool: 'notion_list_tasks', args: { ...args, assignee: who.id } };
    }
    if (!o.text && !o.within_days) return { ask: 'Say what to look for in Notion.' };
    return { args: { ...(o.text ? { query: o.text } : {}), ...(o.within_days ? { edited_within_days: o.within_days } : {}) } };
  },
};

/** Start and end of a calendar period. Days start at midnight in the server's time zone. */
export function periodRange(period, now = new Date()) {
  const day = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const monday = -((now.getDay() + 6) % 7);
  const [from, to] = {
    today: [day(0), day(1)],
    tomorrow: [day(1), day(2)],
    this_week: [day(monday), day(monday + 7)],
    next_week: [day(monday + 7), day(monday + 14)],
    last_week: [day(monday - 7), day(monday)],
    next_30_days: [now, day(30)],
  }[period] || [now, day(7)];
  return { timeMin: from.toISOString(), timeMax: to.toISOString() };
}

const calendar = {
  shape: {
    period: z.enum(['today', 'tomorrow', 'this_week', 'next_week', 'last_week', 'next_7_days', 'next_30_days']).optional().describe('Which days to list (default next_7_days)'),
    person: z.string().optional().describe("Only for someone else's calendar: their name as written. Leave out for the user's own"),
  },
  async build(o, now = new Date()) {
    const args = { ...periodRange(o.period, now), max_results: 25 };
    if (!o.person || isSelf(o.person)) return { args };
    const who = await accountOf(o.person, 'calendar');
    return who.ask ? who : { args: { ...args, calendarId: who.id } };
  },
};

const slack = {
  shape: {
    channel: z.string().optional().describe('Only when the request names a channel'),
    text,
    within_days: withinDays,
  },
  async build(o, now = new Date()) {
    return { args: { ...(o.text ? { query: o.text } : {}), ...(o.channel ? { channel: o.channel } : {}), ...(o.within_days ? { oldest: String(Math.floor(now.getTime() / 1000) - o.within_days * 86400) } : {}) } };
  },
};

export const SEARCH_OPTIONS = { github, jira, notion, calendar, slack };

/**
 * The records an integration's agent found for the last answer, kept with that answer.
 * @typedef {{ integration: string, tool: string, args: Record<string, any>, ids?: string[], ticketKeys?: string[], mentions?: string[], note?: string }} FoundRecords
 *   tool, args: the read that found them. ids: all of them, not only the ones listed; left out when the
 *   source had more than were read. ticketKeys: the Jira tickets that GitHub items name. Between two
 *   steps (steps.js), mentions: only items that name these tickets; note: what the reader must know
 */

/** A search for this many keys still fits in a web address. */
const MAX_KEYS_IN_SEARCH = 200;
const withoutOrder = (jql) => jql.replace(/\s+ORDER BY .*$/i, '');

/** The parts of a GitHub search by what they decide, so that a new part replaces an old one of its kind. */
function githubParts(query) {
  const kind = (part) => (/^is:(?:open|closed|merged)$/.test(part) ? 'state' : /^(?:is|no|[\w-]+):/.test(part) && !part.startsWith('label:') ? part.split(':')[0] : part);
  return new Map((query.match(/[\w-]+:"[^"]*"|\S+/g) || []).map((part) => [kind(part), part]));
}

/** How a search is kept to the records of the last answer, per read tool. `next`: the new search, or null for "all of them". */
const NARROW = {
  jira_search: ({ args, ids }, next) => {
    const those = ids?.length <= MAX_KEYS_IN_SEARCH ? `key in (${ids.join(', ')})` : `(${withoutOrder(args.jql)})`;
    return { jql: `${those}${next ? ` AND ${withoutOrder(next.jql)}` : ''} ORDER BY updated DESC`, max_results: args.max_results, full: true };
  },
  // GitHub cannot search for a list of numbers: the old search goes along, and `only` drops the rest.
  search_issues: ({ args }, next) => ({ query: [...new Map([...githubParts(args.query), ...githubParts(next?.query || '')]).values()].join(' '), full: true }),
  notion_list_tasks: (_last, next) => next || {},
};

/** Whether the records this read finds can be asked about again. */
export const canNarrow = (tool) => tool in NARROW;

/**
 * The search for a question about the records of the last answer: the chosen options decide which of
 * them, and code keeps the search to them.
 * @param {FoundRecords} last
 * @param {Record<string, any>} options as chosen by the model and corrected by fitToQuestion
 * @returns {Promise<{ tool: string, args: Record<string, any>, applied: string } | { ask: string }>}
 *   applied: the conditions in words, so that the reader sees one that was missed
 */
export async function buildWithin(last, options) {
  const { shape, build } = SEARCH_OPTIONS[last.integration];
  const chosen = Object.fromEntries(Object.entries(options).filter(([k]) => k in shape || k === 'reviewer'));
  // Between two steps the ticket keys decide. A word like "stuck" is often given as a topic, and matches no title.
  if (last.note) delete chosen.text;
  // The kind of record is known, and the model sometimes picks the other one.
  if (last.integration === 'github') {
    chosen.type = /\bis:pr\b/.test(last.args.query) ? 'pull_request' : 'issue';
    if (chosen.type === 'pull_request' && isNobody(chosen.person || '')) delete chosen.person;
  }
  if (last.integration === 'notion') chosen.tasks = true;
  const next = Object.keys(chosen).length > 0 ? await build(chosen) : { args: null };
  if (next.ask) return next;
  const args = NARROW[last.tool](last, next.args);
  // Listing tasks ignores the topic outside a follow-up, where "todos" is often given as one.
  if (last.integration === 'notion' && chosen.text) args.text = chosen.text;
  const applied = Object.entries(chosen).filter(([k]) => !['type', 'tasks'].includes(k)).map(([k, v]) => `${k.replaceAll('_', ' ')}: ${v === true ? 'yes' : v}`).join(', ');
  return { tool: last.tool, applied, args: { ...args, ...(last.ids ? { only: last.ids } : {}), ...(last.mentions ? { mentions: last.mentions } : {}) } };
}
