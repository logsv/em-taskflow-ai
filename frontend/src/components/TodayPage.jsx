import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../services/apiClient.js';
import logger from '../utils/logger.js';
import { Badge, Button, Card, SectionHeader } from './ui';
import './TodayPage.css';

const KIND = { BLOCKED: ['critical', 'Blocked'], OVERDUE: ['critical', 'Overdue'], NOT_STARTED: ['warning', 'Not started'] };
const RELATION = { review: ['warning', 'Your review'], mine: ['primary', 'Yours'], team: ['neutral', 'Team'] };
const SEVERITY = { CRITICAL: 'critical', WARNING: 'warning' };

/** The browser's calendar day as ISO times: the server does not know the owner's time zone. */
export function dayBounds(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** "3h" or "6 days": how long something has been open. */
export function openFor(hours) {
  if (hours === null || hours === undefined) return '';
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)} days`;
}

const clock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** Provider link in a new tab, or plain text when there is no web address. */
export function ExternalLink({ url, children }) {
  return /^https?:\/\//.test(url || '') ? <a href={url} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
}

function Row({ badge, title, url, detail }) {
  return (
    <li className="today-row">
      {badge && <Badge variant={badge[0]}>{badge[1]}</Badge>}
      <div className="today-row-text">
        <ExternalLink url={url}>{title}</ExternalLink>
        {detail && <p className="today-row-detail">{detail}</p>}
      </div>
    </li>
  );
}

const meetingRow = (m) => (
  <Row key={m.id} url={m.url} title={m.summary}
    badge={['info', m.allDay ? 'All day' : clock(m.start)]}
    detail={[!m.allDay && m.end ? `Until ${clock(m.end)}` : null, m.people > 1 ? `${m.people} people` : null, m.myResponse === 'no reply' ? 'You have not replied' : null].filter(Boolean).join(' · ')} />
);
export const pullRequestRow = (p) => (
  <Row key={p.number} url={p.url} title={`#${p.number} ${p.title}`} badge={RELATION[p.relation] || null}
    detail={[p.openHours !== null ? `Open ${openFor(p.openHours)}${p.reasons.length ? `, ${p.reasons.join(' and ')}` : ''}.` : null, p.nextStep].filter(Boolean).join(' ')} />
);
export const ticketRow = (t) => (
  <Row key={t.key} url={t.url} title={`${t.key} ${t.summary}`} badge={KIND[t.kind] || ['neutral', t.state || 'Open']}
    detail={t.reasons.join(' ') || (t.dueDate ? `Due ${t.dueDate}` : '')} />
);
const todoRow = (t, i) => <Row key={`${i}-${t.text}`} title={t.text} />;
export const actionRow = (a) => (
  <Row key={a.id} title={a.title} badge={[SEVERITY[a.severity] || 'info', a.severity.toLowerCase()]}
    detail={[a.assigneeName, a.suggestedAction].filter(Boolean).join(' · ')} />
);

const SECTIONS = [
  { source: 'meetings', title: 'Meetings today', tool: 'Google Calendar', empty: 'No meetings today.', row: meetingRow },
  { source: 'actions', title: 'Top action items', tool: 'The app database', empty: 'No open action items.', row: actionRow },
  { source: 'pull-requests', title: 'Pull requests', tool: 'GitHub', empty: 'No pull request waits on you or is stuck.', row: pullRequestRow },
  { source: 'tickets', title: 'My Jira tickets', tool: 'Jira', empty: 'No open ticket is assigned to you.', row: ticketRow },
  { source: 'todos', title: 'Notion todos', tool: 'Notion', empty: 'Nothing left to do on this page.', row: todoRow },
];

function sectionNote(source, data) {
  if (source === 'todos') {
    if (!data.page) return 'No Notion page with "Todo" in its title was found.';
    const edited = data.page.editedAt ? `, last edited ${new Date(data.page.editedAt).toLocaleDateString()}` : '';
    return <>From <ExternalLink url={data.page.url}>{data.page.title}</ExternalLink>{edited}.</>;
  }
  if (source === 'tickets' && (data.more || data.total > data.items.length)) {
    const shown = `Showing ${data.items.length} of ${data.total}${data.more ? ' or more' : ''}, most urgent first.`;
    return data.note ? `${shown} ${data.note}` : shown;
  }
  if (source === 'actions' && data.total > data.items.length) return `Showing the ${data.items.length} most severe of ${data.total}.`;
  return data.note || null;
}

function Section({ section, data, onOpenAdmin, onOpenActionHub }) {
  const { source, title, tool, empty, row } = section;
  const note = data?.status === 'ok' ? sectionNote(source, data) : null;
  let body;
  if (!data) body = <p className="today-message">Loading…</p>;
  else if (data.status === 'not_connected') {
    body = <div className="today-message">{tool} is not connected. <Button size="sm" onClick={onOpenAdmin}>Connect it</Button></div>;
  } else if (data.status !== 'ok') body = <p className="today-message" role="status">Unavailable: {tool} did not answer. Refresh to try again.</p>;
  else if (data.items.length === 0) body = source === 'todos' && !data.page ? null : <p className="today-message">{empty}</p>;
  else body = <ul className="today-list">{data.items.map(row)}</ul>;

  return (
    <Card className="today-section" role="region" aria-label={title}>
      <SectionHeader size="sm" title={title} count={data?.status === 'ok' ? data.total ?? data.items.length : undefined}
        actions={source === 'actions' && <Button size="sm" variant="ghost" onClick={onOpenActionHub}>Open all</Button>} />
      {body}
      {note && <p className="today-note">{note}</p>}
    </Card>
  );
}

/** "My Day": what needs the signed-in owner today. Each source loads, and fails, on its own. */
export default function TodayPage({ onBackToChat, onOpenAdmin, onOpenActionHub }) {
  const [data, setData] = useState({});
  const [round, setRound] = useState(0);

  const load = useCallback((isCurrent) => {
    setData({});
    for (const { source } of SECTIONS) {
      const query = source === 'meetings' ? `?${new URLSearchParams(dayBounds())}` : '';
      apiFetch(`/today/${source}${query}`)
        .then(async (res) => (res.ok ? res.json() : { status: 'unavailable', items: [] }))
        .catch((err) => {
          logger.warn('Failed to load part of My Day', { source, error: err.message });
          return { status: 'unavailable', items: [] };
        })
        .then((result) => { if (isCurrent()) setData((prev) => ({ ...prev, [source]: result })); });
    }
  }, []);

  useEffect(() => {
    let current = true;
    load(() => current);
    return () => { current = false; };
  }, [load, round]);

  const loading = SECTIONS.some(({ source }) => !data[source]);
  return (
    <div className="today-page">
      <header className="today-header">
        <Button variant="ghost" size="sm" onClick={onBackToChat}>← Chat</Button>
        <div className="today-heading">
          <h1>My Day</h1>
          <p>{new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}</p>
        </div>
        <Button size="sm" loading={loading} onClick={() => setRound((n) => n + 1)} ariaLabel="Refresh">Refresh</Button>
      </header>
      <main className="today-sections">
        {SECTIONS.map((section) => (
          <Section key={section.source} section={section} data={data[section.source]} onOpenAdmin={onOpenAdmin} onOpenActionHub={onOpenActionHub} />
        ))}
      </main>
    </div>
  );
}
