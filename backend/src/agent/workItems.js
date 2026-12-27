/**
 * Tickets, issues and pull requests found by the tools, shown with their links. The summary agent
 * decides whether the user wants the records themselves or something wider; the rows are written here
 * from the tool data, so none is dropped, added or given a wrong link.
 */
import { getDirectOrFormattedGithubUrl, getDirectOrFormattedJiraUrl, formatMarkdownLinkOrCode } from '../utils/urlHelper.js';

const MAX_LISTED = 50;
const PRIORITY_ORDER = ['highest', 'blocker', 'critical', 'high'];

const isImportant = (item) => PRIORITY_ORDER.includes(String(item.priority || '').toLowerCase());
const rank = (item) => (isImportant(item) ? PRIORITY_ORDER.indexOf(item.priority.toLowerCase()) : PRIORITY_ORDER.length);
const cell = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

const ticket = (i) => ({
  ref: i.key, url: getDirectOrFormattedJiraUrl(i), title: i.summary, status: i.status, priority: i.priority || null, who: i.assignee, due: i.due_date || null,
});
const githubItem = (i) => ({ ref: `#${i.number}`, url: getDirectOrFormattedGithubUrl(i), title: i.title, status: i.state, priority: null, who: i.user || i.author, due: null });

const notionTask = (i) => ({ ref: i.title, url: i.url, title: i.database, status: i.status, priority: i.priority || null, who: null, due: i.due || null });

const NOT_READ = new Set(['UNAVAILABLE', 'FAILED', 'INVALID_INPUT']);
const SYSTEMS = { jira: 'Jira', github: 'GitHub', notion: 'Notion' };

function parsed(entry) {
  if (typeof entry !== 'string') return entry?.data || null;
  try {
    return JSON.parse(entry);
  } catch {
    return null; // plain text from a worker, not tool data
  }
}

/** Whether the tools returned nothing but work items (hand-off messages between agents are not data). */
export function onlyWorkItems(evidence = []) {
  const data = evidence.filter(parsed);
  const groups = data.map((e) => workItemsIn([e]));
  return groups.every((g) => g.length > 0) && groups.flat().some((g) => !g.notRead);
}

/**
 * The work items in the tools' results, one group per system (empty when it found none).
 * @param {Array<object|string>} evidence tool runs or raw tool outputs
 * @returns {Array<{ system: string, items: Array<object>, total: number, more: boolean }>}
 */
export function workItemsIn(evidence = []) {
  const groups = new Map();
  const add = (system, items, { total, more = false, cached_at: cachedAt } = {}) => {
    const group = groups.get(system) || { system, items: [], total: 0, more: false };
    const known = new Set(group.items.map((i) => i.url || i.ref));
    group.items.push(...items.filter((i) => i.ref && !known.has(i.url || i.ref)));
    group.total = Math.max(group.total, total || 0, group.items.length);
    group.more = group.more || more;
    group.cachedAt = group.cachedAt || cachedAt;
    groups.set(system, group);
  };
  for (const data of evidence.map(parsed)) {
    if (Array.isArray(data?.issues)) add('Jira', data.issues.filter((i) => i?.key).map(ticket), data);
    if (Array.isArray(data?.items) && data.source === 'github_live_api') add('GitHub', data.items.filter((i) => i?.number).map(githubItem), { total: data.total_count });
    if (Array.isArray(data?.tasks) && data.source === 'notion_live_api') add('Notion', data.tasks.map(notionTask), data);
    if (NOT_READ.has(data?.status) && SYSTEMS[data.service]) groups.set(SYSTEMS[data.service], { system: SYSTEMS[data.service], items: [], total: 0, more: false, notRead: true });
    if (Array.isArray(data?.high_priority_tickets)) add('Jira', data.high_priority_tickets.map(ticket));
  }
  const order = Object.values(SYSTEMS);
  return [...groups.values()].sort((a, b) => order.indexOf(a.system) - order.indexOf(b.system));
}

/** Table head and the cells after link, title and status, per system. */
const COLUMNS = {
  Jira: [['Ticket', 'Title', 'Status', 'Priority', 'Assignee', 'Due'], (i) => [cell(i.priority || 'not set'), cell(i.who || 'unassigned'), cell(i.due || '—')]],
  GitHub: [['Item', 'Title', 'State', 'Opened by'], (i) => [cell(i.who || 'unknown')]],
  Notion: [['Task', 'Database', 'Status', 'Priority', 'Due'], (i) => [cell(i.priority || 'not set'), cell(i.due || '—')]],
};

function table({ system, items, total, more, notRead, cachedAt }) {
  const copy = cachedAt ? ` Read at ${cachedAt.slice(11, 16)} UTC, kept for up to 5 minutes.` : '';
  if (notRead) return `**${system}**: could not be read, so its items are missing here.`;
  if (items.length === 0) return `**${system}**: none found.${copy}`;
  const shown = [...items].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_LISTED);
  const [head, row] = COLUMNS[system];
  const count = shown.length < total ? `${shown.length} of ${total}` : more ? `first ${shown.length}, ${system} has more` : `${shown.length}`;
  const rows = shown.map((i) => [formatMarkdownLinkOrCode(cell(i.ref), i.url), cell(i.title), cell(i.status || 'not set'), ...row(i)]);
  const counts = [countBy(items, (i) => i.status || 'no status'), ...(system === 'GitHub' ? [] : [countBy(items, (i) => `${i.priority || 'no'} priority`)]), ...(system === 'Jira' ? [countBy(items, (i) => i.who || 'unassigned')] : [])].join(' · ');
  return `**${system} (${count})**\n${counts}${copy && `.${copy}`}\n\n${[head, head.map(() => ':---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n')}`;
}

const countBy = (items, of) => Object.entries(items.reduce((counts, i) => ({ ...counts, [of(i)]: (counts[of(i)] || 0) + 1 }), {}))
  .map(([name, n]) => `${n} ${name}`).join(', ');

/** Exact counts for the model to write from, with the important items. */
export function describeWorkItems(groups) {
  return groups.map(({ system, items, total, more, notRead }) => (notRead ? [`${system}: could not be read. Say so; do not report it as zero.`] : [
    `${system}: ${more && total <= items.length ? `more than ${total}` : total} records found, ${items.length} read.`,
    ...(items.length < total ? [`The ${system} lines below cover only the ${items.length} read, not all ${total}.`] : []),
    `${system} by status: ${countBy(items, (i) => i.status || 'unknown')}.`,
    ...(system !== 'GitHub' ? [`${system} by priority: ${countBy(items, (i) => i.priority || 'not set')}.`] : []),
    ...(system === 'Jira' ? [`${system} by assignee: ${countBy(items, (i) => i.who || 'unassigned')}.`] : []),
    ...items.filter(isImportant).slice(0, 5).map((i) => `High priority: ${i.ref} ${i.title}, ${i.status}, ${i.who || 'no assignee given'}, due ${i.due || 'not set'}.`),
  ]).join('\n')).join('\n\n');
}

/** So few that showing them with their links always helps. */
export const isShortList = (groups) => groups.reduce((n, g) => n + g.items.length, 0) <= 5;

/**
 * @param {ReturnType<typeof workItemsIn>} groups
 * @param {boolean} asked the user wants the records themselves; otherwise only the high priority ones are shown
 */
export function renderWorkItems(groups, asked) {
  if (asked) return groups.map(table).join('\n\n');
  const important = groups.flatMap((g) => g.items).filter(isImportant).sort((a, b) => rank(a) - rank(b)).slice(0, MAX_LISTED);
  if (important.length === 0) return '';
  return `**High priority**\n${important.map((i) => `- ${formatMarkdownLinkOrCode(cell(i.ref), i.url)}: ${cell(i.title)} (${[i.priority, i.status, i.who].filter(Boolean).map(cell).join(', ')})`).join('\n')}`;
}
