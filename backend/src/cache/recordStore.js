/**
 * Full Jira and Notion results, kept outside the model's prompt (ADR-016).
 *
 * Code reads every matching record once and keeps the set in Redis for 5 minutes, so follow-up
 * questions count the same records without new API calls. The model never gets the whole set: it asks
 * `queryRecords` for exact counts and a short page of records.
 *
 * Without Redis each call reads live. A failed read throws; it never becomes an empty set.
 */
import { z } from 'zod';
import jiraClient from '../integrations/clients/JiraClient.js';
import notionClient from '../integrations/clients/NotionClient.js';
import { readToolResult, saveToolResult } from './toolResultCache.js';

const STORE = 'record_store';
export const MAX_PAGE = 50;

/**
 * @typedef {{ ref: string, title: string, url: string|null, status: string|null, status_group?: string, type?: string|null, done: boolean, priority: string|null,
 *   assignee: string|null, due_date: string|null, updated: string|null, blocked_by: string|null, database?: string }} StoredRecord
 * @typedef {{ records: StoredRecord[], total: number, more: boolean, complete: boolean, partialReason?: string, readAt: string }} RecordSet
 *   `more`: the source has more than was read. `readAt`: when the source was read.
 */

/**
 * The kept set for this read, or a new one from `load`.
 * @param {string} source
 * @param {Record<string, unknown>} args everything that decides which records are read
 * @param {() => Promise<Omit<RecordSet, 'readAt'> & { cachedAt?: string }>} load
 * @returns {Promise<RecordSet>}
 */
async function readRecords(source, args, load) {
  const kept = await readToolResult(STORE, source, args);
  if (kept) return kept.data;
  const startedAt = new Date().toISOString();
  const { cachedAt, ...read } = await load();
  const set = { ...read, readAt: cachedAt || startedAt };
  // A read that broke off may work next time, and a copy of a copy would outlive the 5 minutes.
  if (read.partialReason !== 'page_failed' && !cachedAt) await saveToolResult(STORE, source, args, set);
  return set;
}

/** Jira's own three groups, whatever a team calls its statuses. */
const STATUS_GROUPS = { new: 'to_do', indeterminate: 'in_progress', done: 'done' };

const jiraRecord = (i) => ({
  ref: i.key,
  title: i.fields?.summary || '',
  url: null, // built from the key and the site address where it is shown
  status: i.fields?.status?.name || null,
  status_group: STATUS_GROUPS[i.fields?.status?.statusCategory?.key],
  type: i.fields?.issuetype?.name || null,
  done: i.fields?.status?.statusCategory?.key === 'done',
  priority: i.fields?.priority?.name || null,
  assignee: i.fields?.assignee?.displayName || null,
  due_date: i.fields?.duedate || null,
  updated: i.fields?.updated || null,
  blocked_by: (i.fields?.issuelinks || []).filter((l) => l.type?.inward === 'is blocked by' && l.inwardIssue).map((l) => l.inwardIssue.key).join(', ') || null,
});

/** Every issue a JQL search matches. */
export function readJiraRecords(jql) {
  // The site and project are part of the key: after a settings change the old set must not be used.
  const { url, projectKey } = jiraClient.getCredentials();
  return readRecords('jira', { jql, url, projectKey }, async () => {
    const { issues, ...read } = await jiraClient.searchAll(jql);
    return { ...read, records: issues.map(jiraRecord) };
  });
}

/** Every open task in the Notion task databases. */
export function readNotionTaskRecords() {
  return readRecords('notion', { list: 'open_tasks' }, async () => {
    const { tasks, more, ...read } = await notionClient.listOpenTasks();
    const records = tasks.map((t) => ({
      ref: t.title, title: t.title, url: t.url || null, status: t.status, done: false, priority: t.priority, assignee: t.assignee || null, due_date: t.due, updated: null, blocked_by: null, database: t.database,
    }));
    return { ...read, records, total: records.length, more, complete: !more };
  });
}

/** Two Notion tasks can have the same title, so their link tells them apart. */
const idOf = (r) => r.url || r.ref;

/** The set without the records outside `ids`. */
export function onlyRecords(set, ids) {
  const wanted = new Set(ids);
  return { ...set, records: set.records.filter((r) => wanted.has(idOf(r))) };
}

/** Asks for the records that nobody is assigned to. */
export const UNASSIGNED = 'unassigned';

const GROUPS = {
  status: (r) => r.status || 'not set',
  priority: (r) => r.priority || 'not set',
  assignee: (r) => r.assignee || UNASSIGNED,
  database: (r) => r.database || 'not set',
};

/** The only questions a stored set answers. Unknown options are refused, not ignored. */
export const RecordQuery = z.object({
  status: z.string().optional(),
  status_group: z.enum(['to_do', 'in_progress', 'done']).optional().describe('Jira only'),
  type: z.string().optional().describe('Jira only, e.g. Bug'),
  priority: z.string().optional(),
  assignee: z.string().optional().describe('Name of one person, or "unassigned"'),
  text: z.string().optional().describe('Words in the title'),
  open: z.boolean().optional().describe('true: not done, false: done'),
  blocked: z.boolean().optional().describe('true: waits on another record'),
  overdue: z.boolean().optional(),
  due_within_days: z.number().int().positive().optional(),
  group_by: z.array(z.enum(/** @type {[string, ...string[]]} */ (Object.keys(GROUPS)))).default([]),
  sort_by: z.enum(['due_date', 'priority', 'updated']).optional().describe('Soonest due, most urgent or last changed first. Default: the order of the source'),
  limit: z.number().int().min(0).max(MAX_PAGE).default(20),
}).strict();

const PRIORITIES = ['blocker', 'highest', 'critical', 'high', 'medium', 'low', 'lowest'];
const lower = (value) => String(value ?? '').trim().toLowerCase();
const urgency = (r) => (PRIORITIES.includes(lower(r.priority)) ? PRIORITIES.indexOf(lower(r.priority)) : PRIORITIES.length);
const SORTS = {
  due_date: (a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999'),
  priority: (a, b) => urgency(a) - urgency(b),
  updated: (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0),
};

const words = (name) => lower(name).split(/\s+/);
/** Whether two names can be the same person: "Priya" and "Priya Sharma", but not "Priya Sharma" and "Priya Rao". */
function sameName(a, b) {
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  return short.every((word) => long.includes(word));
}

/** The date `offset` days from `now`, in the server's time zone, as sources write due dates. */
function dayOf(now, offset = 0) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Exact counts and a short page from a set. `found` counts the records that were read; with `more`,
 * the source has others, so it is a minimum.
 * @param {RecordSet} set
 * @param {z.input<typeof RecordQuery>} query
 */
export function queryRecords(set, query = {}, now = new Date()) {
  const q = RecordQuery.parse(query);
  const today = dayOf(now);
  const due = (r) => String(r.due_date || '').slice(0, 10);
  const tests = [
    q.status && ((r) => lower(r.status) === lower(q.status)),
    q.status_group && ((r) => r.status_group === q.status_group),
    q.type && ((r) => lower(r.type) === lower(q.type)),
    q.priority && ((r) => lower(r.priority) === lower(q.priority)),
    q.assignee && ((r) => GROUPS.assignee(r).split(', ').some((name) => sameName(name, q.assignee))),
    q.text && ((r) => lower(q.text).split(/\s+/).every((word) => lower(r.title).includes(word))),
    q.open !== undefined && ((r) => r.done !== q.open),
    q.blocked !== undefined && ((r) => Boolean(r.blocked_by) === q.blocked),
    q.overdue !== undefined && ((r) => Boolean(!r.done && due(r) && due(r) < today) === q.overdue),
    q.due_within_days && ((r) => due(r) >= today && due(r) <= dayOf(now, q.due_within_days)),
  ].filter(Boolean);
  const found = set.records.filter((r) => tests.every((test) => test(r)));
  const count = (of) => {
    const counts = new Map();
    for (const r of found) counts.set(of(r), (counts.get(of(r)) || 0) + 1);
    return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
  };
  return {
    found: found.length,
    counts: Object.fromEntries(q.group_by.map((name) => [name, count(GROUPS[name])])),
    ids: found.map(idOf),
    records: (q.sort_by ? [...found].sort(SORTS[q.sort_by]) : found).slice(0, q.limit),
    read: set.records.length,
    more: set.more,
    complete: set.complete,
    ...(set.partialReason ? { partialReason: set.partialReason } : {}),
    readAt: set.readAt,
  };
}
