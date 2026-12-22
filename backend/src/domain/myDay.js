/**
 * What "My Day" shows, worked out from live GitHub, Notion and Google Calendar records.
 * Pure functions: nothing here reads a source or guesses a missing value.
 */
import { prBlockers } from './auditSignals.js';

const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const TODO_TITLE = /\bto[\s-]?dos?\b/i;
/** Blockers on someone else's pull request that an engineering manager would act on. */
const TEAM_BLOCKERS = new Set(['conflict', 'checks', 'changes_requested', 'no_reviewer', 'ready']);

/**
 * Open pull requests that wait on `login`, belong to them, or are stuck. Pull requests waiting on
 * their review come first, then their own, then the rest of the team's.
 */
export function pullRequestsForMe(pulls, states, login, now = Date.now()) {
  const me = lower(login);
  const order = { review: 0, mine: 1, team: 2 };
  return (pulls || [])
    .map((pr) => {
      const blockers = prBlockers(states.get(pr.number));
      const requested = Boolean(me) && (pr.requested_reviewers || []).some((r) => lower(r?.login) === me);
      const relation = requested ? 'review' : me && lower(pr.user?.login) === me ? 'mine' : 'team';
      const created = Date.parse(pr.created_at);
      return {
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        author: pr.user?.login || null,
        openHours: Number.isNaN(created) ? null : Math.max(0, Math.floor((now - created) / 3600000)),
        relation,
        reasons: blockers.map((b) => b.text),
        nextStep: requested ? 'Review it.' : blockers[0]?.action || null,
        stuck: blockers.some((b) => TEAM_BLOCKERS.has(b.key)),
      };
    })
    .filter((pr) => pr.relation !== 'team' || pr.stuck)
    .sort((a, b) => order[a.relation] - order[b.relation] || (b.openHours ?? 0) - (a.openHours ?? 0));
}

/** Title of a Notion search result (REST page properties, or the MCP search shape). */
export function notionTitle(page) {
  const parts = Array.isArray(page?.title)
    ? page.title
    : Object.values(page?.properties || {}).find((p) => p?.type === 'title')?.title;
  return (parts || []).map((t) => t?.plain_text || '').join('').trim();
}

/** The most recently edited page whose title says it is a todo list, or null. */
export function pickTodoPage(results) {
  return (results || [])
    .filter((p) => p?.object === 'page' && p.id && TODO_TITLE.test(notionTitle(p)))
    .sort((a, b) => (Date.parse(b.last_edited_time) || 0) - (Date.parse(a.last_edited_time) || 0))[0] || null;
}

const plain = (text) => text
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<[^>]*>/g, '')
  .replace(/\*\*|~~|`/g, '')
  .trim();

/** Checkboxes on a Notion page: `to_do` blocks (REST) or `- [ ]` lines (Notion MCP markdown). */
export function parseTodos(blocks) {
  const todos = [];
  for (const block of blocks || []) {
    const body = block?.[block?.type];
    const text = (body?.rich_text || []).map((t) => t?.plain_text || '').join('');
    const line = text.match(/^\s*[-*] \[( |x)\]\s*(.*)$/i);
    if (block?.type === 'to_do') todos.push({ text: plain(text), done: Boolean(body.checked) });
    else if (line) todos.push({ text: plain(line[2]), done: line[1] !== ' ' });
  }
  return todos.filter((t) => t.text);
}

/** Calendar events that are really meetings to attend: not cancelled, not declined, not a location marker. */
export function isMyMeeting(event) {
  if (event?.status === 'cancelled' || event?.eventType === 'workingLocation') return false;
  return !(event?.attendees || []).some((a) => a.self && a.responseStatus === 'declined');
}
