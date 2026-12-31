import { ticketKeys } from '../utils/ticketKeys.js';

/**
 * Agenda for a 1-on-1, built only from open work that was read live. Every topic carries the
 * record it comes from. No scores, no comparison with other people, no generated advice.
 */
const MAX_IN_PROGRESS = 3;

/**
 * @param {{ tickets: object[], pullRequests: object[], actions: object[] }} work
 * @returns {{ topic: string, why: string, url: string | null }[]} most urgent first
 */
export function buildAgenda({ tickets = [], pullRequests = [], actions = [] }) {
  const ticket = (t, topic) => ({ topic: `${topic} ${t.key}: ${t.summary}`, why: t.reasons.join(' ') || `Status: ${t.state}.`, url: t.url });
  const signalled = (kind, topic) => tickets.filter((t) => t.kind === kind).map((t) => ticket(t, topic));
  return [
    ...signalled('BLOCKED', 'Unblock'),
    ...signalled('OVERDUE', 'Agree a new date or scope for'),
    ...pullRequests.filter((p) => p.stuck).map((p) => ({ topic: `Get PR #${p.number} moving: ${p.title}`, why: `It ${p.reasons.join(' and ')}.`, url: p.url })),
    ...actions.map((a) => ({ topic: `Follow up: ${a.title}`, why: a.suggestedAction || 'Open action item.', url: null })),
    ...signalled('NOT_STARTED', 'Decide when to start'),
    ...tickets.filter((t) => !t.kind && t.inProgress).slice(0, MAX_IN_PROGRESS).map((t) => ticket(t, 'Check progress on')),
  ];
}

const MAX_OPEN = 12;
const MAX_FINISHED = 5;
const RECENT_DAYS = 14;

/** Finished work counts from the last 1-on-1, or from two weeks ago when none is known. */
export function finishedSince(lastAt, now = Date.now()) {
  return lastAt || new Date(now - RECENT_DAYS * 86400000).toISOString();
}

/**
 * The records a 1-on-1 brief picks its points from, the most urgent first. Code reads them all;
 * the page lists what is left out here.
 * @param {{ tickets: object[], pullRequests: object[], actions: object[], finished: { tickets: object[], pullRequests: object[] } }} work
 * @returns {Array<{ id: string, url: string|null, facts: object, links: string[] }>} links: tickets that a ticket waits on
 */
export function briefRecords({ tickets = [], pullRequests = [], actions = [], finished }) {
  // The audit writes action items about pull requests and tickets that are in the lists already.
  const listed = new Set([...tickets, ...pullRequests].map((r) => r.url).filter(Boolean));
  const others = (key, ...texts) => ticketKeys(...texts).filter((k) => k !== key);
  const open = [
    ...tickets.map((t) => ({ urgent: Boolean(t.kind), id: t.key, url: t.url, facts: { title: t.summary, status: t.state, due: t.dueDate, problems: t.reasons }, links: others(t.key, ...t.reasons) })),
    ...pullRequests.map((p) => ({ urgent: p.stuck, id: `#${p.number}`, url: p.url, facts: { title: p.title, state: 'open pull request', hours_open: p.openHours, problems: p.stuck ? p.reasons : [] }, links: [] })),
    ...actions.filter((a) => !listed.has(a.url)).map((a, i) => ({ urgent: false, id: `action ${i + 1}`, label: a.title, url: a.url || null, facts: { title: a.title, state: 'open action item', suggested: a.suggestedAction || null }, links: [] })),
  ];
  const done = [
    ...finished.tickets.map((t) => ({ id: t.key, url: t.url, facts: { title: t.title, state: 'finished ticket' }, links: [] })),
    ...finished.pullRequests.map((p) => ({ id: `#${p.number}`, url: p.url, facts: { title: p.title, state: 'merged pull request' }, links: [] })),
  ];
  return [...open.filter((r) => r.urgent), ...open.filter((r) => !r.urgent)].slice(0, MAX_OPEN)
    .concat(done.slice(0, MAX_FINISHED))
    .map(({ id, label, url, facts, links }) => ({ id, label, url, facts, links }));
}
