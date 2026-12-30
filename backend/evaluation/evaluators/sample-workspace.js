/**
 * A fixed Jira, GitHub and Notion workspace for evaluations of whole questions. The planner, the agents
 * and their tools run as in the app; only the network calls and the team roster are replaced.
 */
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import notionClient from '../../src/integrations/clients/NotionClient.js';
import { workItemsIn } from '../../src/agent/workItems.js';
import identityService from '../../src/services/identityService.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';

const DAY = 86400000;
const NOW = new Date();
/** The date `days` from today, as Jira and Notion write due dates. */
const dayAt = (days) => {
  const d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const TODAY = dayAt(0);

const PEOPLE = [
  { id: 'm1', displayName: 'Sam Rao', githubUsername: 'samrao', jiraAccountId: 'jira-sam', email: 'sam@example.com' },
  { id: 'm2', displayName: 'Priya Sharma', githubUsername: 'priyas', jiraAccountId: 'jira-priya', email: 'priya@example.com' },
  { id: 'm3', displayName: 'Alex Kumar', githubUsername: 'alexk', jiraAccountId: 'jira-alex', email: 'alex@example.com' },
];
const [ME, PRIYA, ALEX] = PEOPLE;

const STATUSES = [['Blocked', 'indeterminate'], ['In Progress', 'indeterminate'], ['In Progress', 'indeterminate'], ['To Do', 'new'], ['To Do', 'new'], ['To Do', 'new'], ['In Review', 'indeterminate'], ['Done', 'done']];
const TOPICS = ['Login timeout', 'Billing export', 'Search filters', 'Payment retries', 'Onboarding emails', 'Audit log', 'Saved cards'];

/** More open tickets than one answer lists (50), so an answer that covers only the listed ones is wrong. */
export const TICKETS = Array.from({ length: 80 }, (_, n) => {
  const i = n + 1;
  const [status, category] = STATUSES[i % 8];
  return {
    ref: `ENG-${i}`,
    title: `${TOPICS[i % 7]} ${i}`,
    status,
    category,
    type: ['Bug', 'Story', 'Task', 'Task', 'Bug'][i % 5],
    priority: ['Medium', 'High', 'Medium', 'Low'][(i >> 1) % 4],
    who: [null, PRIYA, PRIYA, ALEX, ME, PRIYA, ALEX][i % 7],
    due: [dayAt(-5), dayAt(3), null][i % 3],
    sprint: i % 4 < 2,
    updatedDaysAgo: i % 30,
  };
});

/** Pull requests and issues. A pull request that names a ticket belongs to it. */
const REVIEWS = ['required', 'approved', 'changes_requested'];
export const GITHUB_ITEMS = [
  ...TICKETS.filter((t) => t.status === 'Blocked' || t.status === 'In Review').map((t, n) => ({
    ref: `#${101 + n}`, number: 101 + n, isPr: true, title: `${t.ref} ${t.title}`, ticket: t.ref, state: n % 5 === 4 ? 'closed' : 'open', merged: n % 5 === 4,
    author: [PRIYA, ALEX, ME][n % 3], review: REVIEWS[n % 3 === 0 ? 0 : (n >> 1) % 3], reviewer: n % 4 === 0 ? ME : ALEX, label: n % 2 ? 'backend' : 'frontend', updatedDaysAgo: n,
  })),
  ...Array.from({ length: 10 }, (_, n) => ({
    ref: `#${131 + n}`, number: 131 + n, isPr: false, title: `${TOPICS[n % 7]} report ${n}`, state: n % 5 === 4 ? 'closed' : 'open', merged: false,
    author: [PRIYA, ALEX, ME][n % 3], assignee: [ALEX, ME, null][n % 3], label: n % 2 ? 'bug' : 'docs', updatedDaysAgo: n * 3,
  })),
];

export const NOTION_TASKS = Array.from({ length: 12 }, (_, n) => ({
  ref: `Task ${n + 1}: ${['Hiring plan', 'Budget review', 'Offsite agenda', 'Vendor contract'][n % 4]}`,
  status: n % 3 ? 'Not started' : 'In progress',
  priority: ['High', 'Low', null][n % 3],
  who: [ME, PRIYA, null, ALEX][(n >> 1) % 4],
  due: [dayAt(-3), null, dayAt(2)][n % 3],
}));

const FIELDS = {
  statusCategory: (t) => ({ new: 'To Do', indeterminate: 'In Progress', done: 'Done' })[t.category],
  status: (t) => t.status,
  issuetype: (t) => t.type,
  priority: (t) => t.priority,
  assignee: (t) => t.who?.jiraAccountId,
  duedate: (t) => t.due,
};

/** One JQL condition of the kinds integrationOptions.js writes. Anything else is an error, never "no match". */
function jqlCondition(text) {
  const [, field, op, raw] = text.match(/^(\w+)\s*(!=|>=|<=|=|<|~|\bis\b|\bin\b)\s*(.+)$/) || [];
  const value = raw?.replace(/^"|"$/g, '').replace(/\\(.)/g, '$1');
  if (field === 'key') return (t) => raw.replace(/[()]/g, '').split(', ').includes(t.ref);
  if (field === 'sprint') return (t) => t.sprint && t.category !== 'done';
  if (field === 'text') return (t) => value.toLowerCase().split(/\s+/).every((w) => t.title.toLowerCase().includes(w));
  if (field === 'updated' || field === 'resolved') return (t) => t.updatedDaysAgo <= Number(raw.match(/\d+/)[0]);
  if (field === 'duedate') {
    const limit = raw === 'startOfDay()' ? TODAY : dayAt(Number(raw.match(/^\d+/)[0]));
    return (t) => Boolean(t.due) && (op === '<' ? t.due < limit : op === '<=' ? t.due <= limit : t.due >= limit);
  }
  if (!FIELDS[field]) throw new Error(`The sample workspace does not know this JQL: ${text}`);
  if (op === 'is' && /^empty$/i.test(value)) return (t) => !FIELDS[field](t);
  return (t) => (String(FIELDS[field](t)).toLowerCase() === value.toLowerCase()) === (op === '=');
}

/** Brackets and AND only. */
function jqlTest(jql) {
  const text = jql.replace(/\s+ORDER BY .*$/i, '').trim();
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '"' && text[i - 1] !== '\\') quoted = !quoted;
    else if (!quoted && text[i] === '(') depth += 1;
    else if (!quoted && text[i] === ')') depth -= 1;
    else if (!quoted && depth === 0 && text.startsWith(' AND ', i)) {
      parts.push(text.slice(start, i));
      start = i + 5;
    }
  }
  parts.push(text.slice(start));
  const tests = parts.map((part) => (part.startsWith('(') && part.endsWith(')') ? jqlTest(part.slice(1, -1)) : jqlCondition(part)));
  return (t) => tests.every((test) => test(t));
}

const QUALIFIERS = {
  is: (v) => (x) => ({ pr: x.isPr, issue: !x.isPr, open: x.state === 'open', closed: x.state === 'closed', merged: x.merged })[v],
  review: (v) => (x) => x.review === v,
  'review-requested': (v) => (x) => x.reviewer?.githubUsername === v,
  author: (v) => (x) => x.author.githubUsername === v,
  assignee: (v) => (x) => x.assignee?.githubUsername === v,
  label: (v) => (x) => x.label === v,
  updated: (v) => (x) => dayAt(-x.updatedDaysAgo) >= v.replace('>=', ''),
  merged: (v) => (x) => x.merged && dayAt(-x.updatedDaysAgo) >= v.replace('>=', ''),
  closed: (v) => (x) => x.state === 'closed' && dayAt(-x.updatedDaysAgo) >= v.replace('>=', ''),
};

function githubTest(query) {
  const tests = (query.match(/[\w-]+:(?:"[^"]*"|\S+)|\S+/g) || []).map((part) => {
    const [, key, value] = part.match(/^([\w-]+):"?([^"]*)"?$/) || [];
    if (!key) return (x) => x.title.toLowerCase().includes(part.toLowerCase());
    if (!QUALIFIERS[key]) throw new Error(`The sample workspace does not know this GitHub search: ${part}`);
    return QUALIFIERS[key](value);
  });
  return (x) => tests.every((test) => test(x));
}

const jiraIssue = (t) => ({
  key: t.ref,
  fields: {
    summary: t.title, status: { name: t.status, statusCategory: { key: t.category } }, issuetype: { name: t.type }, priority: { name: t.priority },
    assignee: t.who && { displayName: t.who.displayName }, duedate: t.due, updated: new Date(NOW.getTime() - t.updatedDaysAgo * DAY).toISOString(), issuelinks: [],
  },
});

const githubItem = (x) => ({
  number: x.number, title: x.title, state: x.state, html_url: `https://github.com/acme/app/${x.isPr ? 'pull' : 'issues'}/${x.number}`, user: { login: x.author.githubUsername }, ...(x.isPr ? { pull_request: {} } : {}),
  repository_url: 'https://api.github.com/repos/acme/app', created_at: new Date(NOW.getTime() - (x.updatedDaysAgo + 2) * DAY).toISOString(), body: '',
});

/** Point the clients and the roster at the sample records for the rest of this process. */
export function useSampleWorkspace() {
  setToolResultCacheClientForTests(null); // nothing is read from or written to the app's Redis
  jiraClient.searchAll = async (jql) => {
    const issues = TICKETS.filter(jqlTest(jql)).map(jiraIssue);
    return { issues, total: issues.length, more: false, complete: true };
  };
  jiraClient.getIssue = async (key) => {
    const found = TICKETS.find((t) => t.ref === key);
    if (!found) throw new Error(`${key} does not exist`);
    return jiraIssue(found);
  };
  githubClient.searchIssues = async (query, { perPage = 15 } = {}) => {
    const items = GITHUB_ITEMS.filter(githubTest(query)).map(githubItem);
    return { total_count: items.length, items: items.slice(0, perPage) };
  };
  githubClient.getIssue = async (number) => githubItem(GITHUB_ITEMS.find((x) => x.number === Number(number)));
  githubClient.getOpenPrStates = async () => new Map(GITHUB_ITEMS.filter((x) => x.isPr && x.state === 'open').map((x) => [x.number, {
    number: x.number, mergeable: 'MERGEABLE', reviewDecision: { approved: 'APPROVED', changes_requested: 'CHANGES_REQUESTED' }[x.review], reviewRequests: { totalCount: 1 },
  }]));
  githubClient.getPullRequests = async () => GITHUB_ITEMS.filter((x) => x.isPr && x.state === 'open').map(githubItem);
  notionClient.listOpenTasks = async () => ({
    tasks: NOTION_TASKS.map((t) => ({ title: t.ref, url: `https://notion.so/${encodeURIComponent(t.ref)}`, status: t.status, priority: t.priority, due: t.due, assignee: t.who?.displayName || null, database: 'Team tasks' })),
    more: false,
  });
  identityService.getAllMembers = async () => PEOPLE;
  identityService.getOwnerMember = async () => ME;
}

export const isOpen = (r) => (r.category ? r.category !== 'done' : r.state ? r.state === 'open' : true);
export const isOverdue = (r) => isOpen(r) && Boolean(r.due) && r.due < TODAY;
export const isDueWithin = (days) => (r) => Boolean(r.due) && r.due >= TODAY && r.due <= dayAt(days);
export const isFor = (name) => (r) => (r.isPr ? r.author : r.assignee ?? r.who)?.displayName === name;

const NONE = { total: 0, refs: [] };

/** The records in the tools' raw outputs, per system: the ones listed and how many there are in all. */
export function refsIn(outputs) {
  const read = { jira: NONE, github: NONE, notion: NONE };
  for (const { system, items, total } of workItemsIn(outputs)) read[system.toLowerCase()] = { total, refs: items.map((i) => i.ref) };
  for (const one of outputs.map((o) => JSON.parse(o))) {
    if (one.key) read.jira = { total: 1, refs: [one.key] };
    if (one.number) read.github = { total: 1, refs: [`#${one.number}`] };
  }
  return read;
}

/** What is wrong with the records of an answer, or null. Lists are cut, so the count must be right too. */
export function recordsProblem({ total, refs }, expected) {
  const wrong = refs.filter((ref) => !expected.includes(ref));
  if (wrong.length) return `${wrong.length} wrong records, e.g. ${wrong[0]}`;
  return total === expected.length ? null : `${total} records instead of ${expected.length}`;
}
