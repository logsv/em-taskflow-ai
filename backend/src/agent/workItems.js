/**
 * Tickets, issues and pull requests found by the tools, shown with their links. The summary agent
 * decides whether the user wants the records themselves or something wider; the rows are written here
 * from the tool data, so none is dropped, added or given a wrong link.
 */
import { STALLED_PR_HOURS } from '../domain/risks.js';
import { getDirectOrFormattedGithubUrl, getDirectOrFormattedJiraUrl, formatMarkdownLinkOrCode } from '../utils/urlHelper.js';

const MAX_LISTED = 50;
const PRIORITY_ORDER = ['highest', 'blocker', 'critical', 'high'];

const isImportant = (item) => PRIORITY_ORDER.includes(String(item.priority || '').toLowerCase());
const rank = (item) => (isImportant(item) ? PRIORITY_ORDER.indexOf(item.priority.toLowerCase()) : PRIORITY_ORDER.length);
const cell = (text) => String(text ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();

const ticket = (i) => ({
  ref: i.key, url: getDirectOrFormattedJiraUrl(i), title: i.summary, status: i.status, priority: i.priority || null, who: i.assignee, due: i.due_date || null,
});
const githubItem = (i) => ({ ref: `#${i.number}`, url: getDirectOrFormattedGithubUrl(i), title: i.title, status: i.state, priority: null, who: i.user || i.author, due: null, progress: i.waits_for && [...(i.stalled ? ['stalled'] : []), ...i.waits_for].join(', ') });

const notionTask = (i) => ({ ref: i.title, url: i.url, title: i.database, status: i.status, priority: i.priority || null, who: i.assignee || null, due: i.due || null });

const NOT_READ = new Set(['UNAVAILABLE', 'FAILED', 'INVALID_INPUT', 'NOT_REACHED']);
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
 * @returns {Array<{ system: string, items: Array<object>, total: number, more: boolean, counts?: object, counted?: number, note?: string, readAt?: string }>}
 *   counts: the tool's own counts over all `counted` records it read, of which `items` is a part
 */
export function workItemsIn(evidence = []) {
  const groups = new Map();
  const add = (system, items, { total, more = false, counts, counted, note, partial_reason: partialReason, read_at: readAt, openPrs } = {}) => {
    // Counts of one read do not cover a second one.
    const group = groups.has(system) ? { ...groups.get(system), counts: undefined } : { system, items: [], total: 0, more: false, counts, counted, partialReason, openPrs };
    group.note = [...new Set([group.note, note].filter(Boolean))].join(' ') || undefined;
    const known = new Set(group.items.map((i) => i.url || i.ref));
    group.items.push(...items.filter((i) => i.ref && !known.has(i.url || i.ref)));
    group.total = Math.max(group.total, total || 0, group.items.length);
    group.more = group.more || more;
    group.readAt = [group.readAt, readAt].filter(Boolean).sort()[0]; // the oldest
    groups.set(system, group);
  };
  for (const data of evidence.map(parsed)) {
    if (Array.isArray(data?.issues)) add('Jira', data.issues.filter((i) => i?.key).map(ticket), data);
    if (Array.isArray(data?.items) && data.source === 'github_live_api') add('GitHub', data.items.filter((i) => i?.number).map(githubItem), { total: data.total_count, note: data.note, openPrs: data.open_pull_requests });
    if (Array.isArray(data?.tasks) && data.source === 'notion_live_api') add('Notion', data.tasks.map(notionTask), data);
    if (NOT_READ.has(data?.status) && SYSTEMS[data.service]) groups.set(SYSTEMS[data.service], { system: SYSTEMS[data.service], items: [], total: 0, more: false, notRead: true, ...(data.status === 'NOT_REACHED' ? { reason: data.message } : {}) });
    if (Array.isArray(data?.high_priority_tickets)) add('Jira', data.high_priority_tickets.map(ticket));
  }
  const order = Object.values(SYSTEMS);
  return [...groups.values()].sort((a, b) => order.indexOf(a.system) - order.indexOf(b.system));
}

/** Table head and the cells after link, title and status, per system. */
const COLUMNS = {
  Jira: [['Ticket', 'Title', 'Status', 'Priority', 'Assignee', 'Due'], (i) => [cell(i.priority || 'not set'), cell(i.who || 'unassigned'), cell(i.due || '—')]],
  GitHub: [['Item', 'Title', 'State', 'Opened by', 'Progress'], (i) => [cell(i.who || 'unknown'), cell(i.progress || '—')]],
  Notion: [['Task', 'Database', 'Status', 'Priority', 'Assignee', 'Due'], (i) => [cell(i.priority || 'not set'), cell(i.who || '—'), cell(i.due || '—')]],
};

/** Most names a count line lists, so that it does not grow with the number of people or statuses. */
const MAX_COUNTED = 10;

const FIELDS = { status: (i) => i.status || 'not set', priority: (i) => i.priority || 'not set', assignee: (i) => i.who || 'unassigned' };

/** "3 To Do, 1 Done": over every record that was read when the tool counted them, else over the listed ones. */
function countBy({ items, counts }, field, label = (name) => name) {
  const all = Object.entries(counts?.[field] || items.reduce((sum, i) => ({ ...sum, [FIELDS[field](i)]: (sum[FIELDS[field](i)] || 0) + 1 }), {}));
  const rest = all.slice(MAX_COUNTED);
  return [...all.slice(0, MAX_COUNTED).map(([name, n]) => `${n} ${label(name)}`), ...(rest.length ? [`${rest.reduce((sum, [, n]) => sum + n, 0)} with ${rest.length} others`] : [])].join(', ');
}

/** What the reader must know about a read: that it is not whole, and when it was made. */
function readNotes({ system, counts, counted, more, note, partialReason, readAt }) {
  return [
    ...(note ? [note] : []),
    ...(counts && more ? [`${partialReason === 'page_failed' ? `${system} stopped answering partway` : `${system} has more than was read`}, so the counts cover only the ${counted} items read.`] : []),
    ...(readAt ? [`Read at ${readAt.slice(11, 16)} UTC, kept for up to 5 minutes.`] : []),
  ].join(' ');
}

/** How the open pull requests are doing, over all that were found. */
function progressLine(openPrs) {
  const reasons = openPrs.flatMap((pr) => pr.waits_for).reduce((sum, text) => ({ ...sum, [text]: (sum[text] || 0) + 1 }), {});
  const stalled = `${openPrs.filter((pr) => pr.stalled).length} of the ${openPrs.length} open pull requests are stalled (open for more than ${STALLED_PR_HOURS} hours)`;
  return [stalled, ...Object.entries(reasons).map(([text, n]) => `${text}: ${n}`)].join(', ');
}

const notReadNote = ({ system, reason }) => (reason ? `**${system}**: ${reason}.` : `**${system}**: could not be read, so its items are missing here.`);

function table(group) {
  const { system, items, total, counts, more, notRead, openPrs } = group;
  const notes = readNotes(group);
  if (notRead) return notReadNote(group);
  if (items.length === 0) return `**${system}**: none found.${notes && ` ${notes}`}`;
  const shown = [...items].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_LISTED);
  const [columns, cells] = COLUMNS[system];
  // Only a search from tickets reads what pull requests wait for.
  const width = system === 'GitHub' && !openPrs ? columns.length - 1 : columns.length;
  const head = columns.slice(0, width);
  const count = shown.length < total ? `${shown.length} of ${counts && more ? 'at least ' : ''}${total}` : more ? `first ${shown.length}, ${system} has more` : `${shown.length}`;
  const rows = shown.map((i) => [formatMarkdownLinkOrCode(cell(i.ref), i.url), cell(i.title), cell(i.status || 'not set'), ...cells(i)].slice(0, width));
  const countLine = [
    countBy(group, 'status', (name) => (name === 'not set' ? 'no status' : name)),
    ...(system === 'GitHub' ? [] : [countBy(group, 'priority', (name) => `${name === 'not set' ? 'no' : name} priority`)]),
    ...(system === 'Jira' ? [countBy(group, 'assignee')] : []),
    ...(openPrs ? [progressLine(openPrs)] : []),
  ].join(' · ');
  return `**${system} (${count})**\n${countLine}${notes && `. ${notes}`}\n\n${[head, head.map(() => ':---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n')}`;
}

/** How many records there are, and how many of them the lines below cover. */
function totalLines({ system, items, total, counts, counted, more }) {
  if (counts) return [more ? `${system}: at least ${total} records found. Only ${counted} were read, and the ${system} lines below cover those. Say that the figures are not complete.` : `${system}: ${total} records found.`];
  return [
    `${system}: ${more && total <= items.length ? `more than ${total}` : total} records found, ${items.length} read.`,
    ...(items.length < total ? [`The ${system} lines below cover only the ${items.length} read, not all ${total}.`] : []),
  ];
}

/** Exact counts for the model to write from, with the important items. */
export function describeWorkItems(groups) {
  return groups.map((group) => (group.notRead ? [`${group.reason || `${group.system}: could not be read`}. Say so; do not report it as zero.`] : [
    ...totalLines(group),
    ...(group.note ? [`Say this too: ${group.note}`] : []),
    `${group.system} by status: ${countBy(group, 'status')}.`,
    ...(group.system !== 'GitHub' ? [`${group.system} by priority: ${countBy(group, 'priority')}.`] : []),
    ...(group.system === 'Jira' ? [`${group.system} by assignee: ${countBy(group, 'assignee')}.`] : []),
    ...(group.openPrs ? [`GitHub: ${progressLine(group.openPrs)}.`] : []),
    ...group.items.filter(isImportant).slice(0, 5).map((i) => `High priority: ${i.ref} ${i.title}, ${i.status}, ${i.who || 'no assignee given'}, due ${i.due || 'not set'}.`),
  ]).join('\n')).join('\n\n');
}

/** So few that showing them with their links always helps. */
export const isShortList = (groups) => groups.reduce((n, g) => n + g.items.length, 0) <= 5;

/**
 * @param {ReturnType<typeof workItemsIn>} groups
 * @param {boolean} asked the user wants the records themselves; otherwise only the high priority ones are
 *   shown, with what the reader must know about each read
 */
export function renderWorkItems(groups, asked) {
  if (asked) return groups.map(table).join('\n\n');
  const important = groups.flatMap((g) => g.items).filter(isImportant).sort((a, b) => rank(a) - rank(b)).slice(0, MAX_LISTED);
  const list = important.length ? `**High priority**\n${important.map((i) => `- ${formatMarkdownLinkOrCode(cell(i.ref), i.url)}: ${cell(i.title)} (${[i.priority, i.status, i.who].filter(Boolean).map(cell).join(', ')})`).join('\n')}` : '';
  const notes = groups.map((g) => (g.notRead ? notReadNote(g) : readNotes(g) && `**${g.system}**: ${readNotes(g)}`)).filter(Boolean).join('\n');
  return [list, notes].filter(Boolean).join('\n\n');
}
