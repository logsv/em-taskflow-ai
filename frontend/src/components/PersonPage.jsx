import React, { useEffect, useState } from 'react';
import { apiFetch } from '../services/apiClient.js';
import logger from '../utils/logger.js';
import { Button, Card, SectionHeader } from './ui';
import { actionRow, ExternalLink, pullRequestRow, ticketRow } from './TodayPage.jsx';
import './TodayPage.css';

/** Same questions for everyone; the page labels them as standing questions, not findings. */
const STANDING_QUESTIONS = [
  'How are you, and how is your workload?',
  'What is in your way that I can remove?',
  'What would you like to learn or do more of?',
];

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

const LISTS = [
  { key: 'pullRequests', title: 'Open pull requests', tool: 'GitHub', field: 'GitHub username', empty: 'No open pull requests.', row: (p) => pullRequestRow({ ...p, relation: null }) },
  { key: 'tickets', title: 'Open Jira tickets', tool: 'Jira', field: 'Jira email', empty: 'No open tickets.', row: ticketRow },
  { key: 'actions', title: 'Open action items', tool: 'The app database', field: 'name', empty: 'No open action items.', row: actionRow },
];

/** Why a source has nothing to show, or null when it was read. */
function problem(data, tool, field) {
  if (data.status === 'not_linked') return `Not checked: add their ${field} in Admin → People.`;
  if (data.status === 'not_connected') return `Not checked: ${tool} is not connected.`;
  if (data.status !== 'ok') return `Unavailable: ${tool} did not answer.`;
  return null;
}

/** Sources that were not read, so a short agenda is not mistaken for "all clear". */
function notChecked(data) {
  return LISTS.filter(({ key }) => data[key].status !== 'ok').map(({ tool }) => tool);
}

/** The agenda as plain text, for pasting into a notes document. */
export function agendaText(data) {
  const missing = notChecked(data);
  return [
    `1:1 with ${data.person.displayName}`,
    ...data.agenda.map((a) => `- ${a.topic} (${a.why.replace(/\.$/, '')})${a.url ? ` ${a.url}` : ''}`),
    ...(missing.length ? [`Not checked: ${missing.join(', ')}`] : []),
    'Standing questions',
    ...STANDING_QUESTIONS.map((q) => `- ${q}`),
  ].join('\n');
}

function OneOnOnes({ data }) {
  if (data.status === 'self') return <p className="today-message">This is you, so there is no 1:1 to track.</p>;
  const reason = problem(data, 'Google Calendar', 'work email');
  if (reason) return <p className="today-message">{reason}</p>;
  return (
    <ul className="today-list">
      <li className="today-row">{data.lastAt ? `Last: ${day(data.lastAt)}` : `Last: none in the past ${data.daysBack} days`}</li>
      <li className="today-row">{data.nextAt ? `Next: ${day(data.nextAt)}` : `Next: none booked in the coming ${data.daysAhead} days`}</li>
    </ul>
  );
}

function Agenda({ data }) {
  const [copied, setCopied] = useState('');
  const missing = notChecked(data);
  const copy = () => navigator.clipboard.writeText(agendaText(data))
    .then(() => setCopied('Copied'))
    .catch((err) => { logger.warn('Copy failed', { error: err.message }); setCopied('Copy failed'); });
  return (
    <Card className="today-section" role="region" aria-label="1:1 agenda">
      <SectionHeader size="sm" title="1:1 agenda" actions={<Button size="sm" onClick={copy}>{copied || 'Copy'}</Button>} />
      {data.agenda.length === 0
        ? <p className="today-message">No blocked, late or stuck work was found.</p>
        : (
          <ol className="today-agenda">
            {data.agenda.map((a) => (
              <li key={a.topic}><ExternalLink url={a.url}>{a.topic}</ExternalLink><p className="today-row-detail">{a.why}</p></li>
            ))}
          </ol>
        )}
      {missing.length > 0 && <p className="today-note">Not checked: {missing.join(', ')}.</p>}
      <h3 className="today-subheading">Standing questions</h3>
      <ul className="today-agenda">{STANDING_QUESTIONS.map((q) => <li key={q}>{q}</li>)}</ul>
    </Card>
  );
}

/** Finished tickets and merged pull requests as one list. */
function finishedList({ tickets, pullRequests }) {
  return [
    ...tickets.items.map((t) => ({ id: t.key, title: `${t.key} ${t.title}`, url: t.url })),
    ...pullRequests.items.map((p) => ({ id: `#${p.number}`, title: `#${p.number} ${p.title}`, url: p.url })),
  ];
}

/** A short brief the local model picks from live records. Made on request: it can take up to a minute. */
function Brief({ personId }) {
  const [state, setState] = useState({ status: 'idle' });
  const prepare = async () => {
    setState({ status: 'loading' });
    try {
      const res = await apiFetch(`/people/${encodeURIComponent(personId)}/brief`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `The server answered ${res.status}`);
      setState({ status: 'ready', brief: body });
    } catch (err) {
      logger.warn('Preparing the 1:1 brief failed', { error: err.message });
      setState({ status: 'error', error: err.message });
    }
  };
  const { status, brief, error } = state;
  const finished = brief ? finishedList(brief.finished) : [];
  const more = brief && (brief.finished.tickets.more || brief.finished.pullRequests.more);
  return (
    <Card className="today-section" role="region" aria-label="1:1 brief">
      <SectionHeader size="sm" title="1:1 brief" actions={<Button size="sm" onClick={prepare} disabled={status === 'loading'}>{status === 'ready' ? 'Prepare again' : 'Prepare brief'}</Button>} />
      {status === 'idle' && <p className="today-message">Picks the points that matter most from their open and finished work, read live.</p>}
      {status === 'loading' && <p className="today-message" role="status">Reading their work and picking the main points. This can take a minute…</p>}
      {status === 'error' && <p className="today-message" role="alert">Could not prepare the brief: {error}</p>}
      {brief && (
        <>
          <p className="today-message">{brief.lastOneOnOne.at ? `Last 1:1: ${day(brief.lastOneOnOne.at)}` : 'Last 1:1: not known'}</p>
          {brief.points.length === 0
            ? <p className="today-message">{brief.considered > 0 ? 'No main point came out of their work. See the lists on this page.' : 'No work was found to talk about.'}</p>
            : (
              <ol className="today-agenda">
                {brief.points.map((p) => <li key={p.id}>{p.url ? <ExternalLink url={p.url}>{p.label}</ExternalLink> : <a href="/actions">{p.label}</a>}: {p.text}</li>)}
              </ol>
            )}
          <h3 className="today-subheading">Finished since {day(brief.since)} ({finished.length}{more ? '+' : ''})</h3>
          <ul className="today-agenda">{finished.map((f) => <li key={f.id}><ExternalLink url={f.url}>{f.title}</ExternalLink></li>)}</ul>
          {brief.notChecked.length > 0 && <p className="today-note">Not checked: {brief.notChecked.join(', ')}.</p>}
          {brief.unread.length > 0 && <p className="today-note">Could not be read: {brief.unread.join(', ')}.</p>}
        </>
      )}
    </Card>
  );
}

/** One person's open work, 1:1 dates and a 1:1 agenda. No scores and no comparison with others. */
export default function PersonPage({ personId, onBack }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    setData(null);
    setError('');
    apiFetch(`/people/${encodeURIComponent(personId)}`)
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `The server answered ${res.status}`);
        if (current) setData(body);
      })
      .catch((err) => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [personId]);

  return (
    <div className="today-page">
      <header className="today-header">
        <Button variant="ghost" size="sm" onClick={onBack}>← Action items</Button>
        <div className="today-heading">
          <h1>{data?.person.displayName || 'Person'}</h1>
          {data?.person.currentLevel && <p>{data.person.currentLevel}{data.person.targetLevel ? ` → ${data.person.targetLevel}` : ''}</p>}
        </div>
      </header>
      {error && <p className="today-message" role="alert">Could not load this person: {error}</p>}
      {!data && !error && <p className="today-message">Loading their open work…</p>}
      {data && (
        <main className="today-sections">
          {!data.person.isOwner && <Brief key={personId} personId={personId} />}
          {!data.person.isOwner && <Agenda data={data} />}
          <Card className="today-section" role="region" aria-label="1:1 meetings">
            <SectionHeader size="sm" title="1:1 meetings" />
            <OneOnOnes data={data.oneOnOnes} />
          </Card>
          {LISTS.map(({ key, title, tool, field, empty, row }) => {
            const reason = problem(data[key], tool, field);
            const { items } = data[key];
            return (
              <Card key={key} className="today-section" role="region" aria-label={title}>
                <SectionHeader size="sm" title={title} count={reason ? undefined : `${items.length}${data[key].more ? '+' : ''}`} />
                {reason || items.length === 0
                  ? <p className="today-message">{reason || empty}</p>
                  : <ul className="today-list">{items.map(row)}</ul>}
              </Card>
            );
          })}
        </main>
      )}
    </div>
  );
}
