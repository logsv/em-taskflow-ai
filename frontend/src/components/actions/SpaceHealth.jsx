import React, { useState } from 'react';
import { apiFetch } from '../../services/apiClient.js';
import logger from '../../utils/logger.js';
import { Button, Card, SectionHeader } from '../ui';
import { ExternalLink } from '../TodayPage.jsx';
import '../TodayPage.css';

/** One rule with its count. The records behind it open on click. */
function Problem({ label, rule, count, checked, items }) {
  const heading = `${label}: ${count === null ? 'not checked' : `${count} of ${checked}`}`;
  if (!items.length) return <li><strong>{heading}</strong><p className="today-row-detail">{rule}</p></li>;
  return (
    <li>
      <details>
        <summary><strong>{heading}</strong></summary>
        <ul>{items.map((i) => <li key={i.url || i.label}><ExternalLink url={i.url}>{i.label}</ExternalLink></li>)}</ul>
        {count > items.length && <p className="today-note">{count - items.length} more are not listed.</p>}
      </details>
      <p className="today-row-detail">{rule}</p>
    </li>
  );
}

function Result({ health }) {
  const { points } = health;
  const found = health.problems.some((p) => p.count > 0);
  return (
    <>
      <p className="today-message">{health.scope}. {health.checked} checked, read {new Date(health.readAt).toLocaleTimeString()}.</p>
      {health.gaps.length > 0 && <ul className="today-agenda" aria-label="Not covered">{health.gaps.map((g) => <li key={g}>{g}</li>)}</ul>}
      <h3 className="today-subheading">Look at these first</h3>
      {points === null && <p className="today-message">The local model gave no answer. The counts below are not affected.</p>}
      {points?.length === 0 && <p className="today-message">{found ? 'No main point came out. See the counts below.' : 'No problem was found by these rules.'}</p>}
      {points?.length > 0 && <ol className="today-agenda">{points.map((p) => <li key={p.id}><ExternalLink url={p.url}>{p.label}</ExternalLink><p className="today-row-detail">{p.text}</p></li>)}</ol>}
      <h3 className="today-subheading">All problems by rule</h3>
      <ul className="today-agenda">{health.problems.map((p) => <Problem key={p.key} {...p} />)}</ul>
    </>
  );
}

/** Runs one check on request and shows its result. It takes up to a minute, so it never starts by itself. */
function useCheck(path) {
  const [state, setState] = useState({ status: 'idle' });
  const run = async (body) => {
    setState({ status: 'loading' });
    try {
      const res = await apiFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
      setState({ status: 'ready', health: data });
    } catch (err) {
      logger.warn('Space health check failed', { path, error: err.message });
      setState({ status: 'error', error: err.message });
    }
  };
  return { ...state, run };
}

function CheckResult({ check, idle }) {
  if (check.status === 'idle') return <p className="today-message">{idle}</p>;
  if (check.status === 'loading') return <p className="today-message" role="status">Reading and counting. This can take a minute…</p>;
  if (check.status === 'error') return <p className="today-message" role="alert">Could not check: {check.error}</p>;
  return <Result health={check.health} />;
}

function JiraHealth() {
  const check = useCheck('/space-health/jira');
  return (
    <Card className="today-section" role="region" aria-label="Jira space health">
      <SectionHeader size="sm" title="Jira space" actions={<Button size="sm" onClick={() => check.run()} disabled={check.status === 'loading'}>Check Jira</Button>} />
      <CheckResult check={check} idle="Counts open tickets that are overdue, out of date, or have no assignee or estimate. Nothing is changed in Jira." />
    </Card>
  );
}

/** Finds a page by its title first: a section is one page and everything under it. */
function NotionHealth() {
  const check = useCheck('/space-health/notion');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState({ status: 'idle', pages: [] });
  const search = async (event) => {
    event.preventDefault();
    setFound({ status: 'loading', pages: [] });
    try {
      const res = await apiFetch(`/space-health/notion/pages?query=${encodeURIComponent(query)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
      setFound({ status: 'ready', pages: data.pages });
    } catch (err) {
      logger.warn('Finding Notion pages failed', { error: err.message });
      setFound({ status: 'error', pages: [], error: err.message });
    }
  };
  return (
    <Card className="today-section" role="region" aria-label="Notion section health">
      <SectionHeader size="sm" title="Notion section" />
      <form className="today-message" onSubmit={search}>
        <label>Top page of the section <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Page title" /></label>{' '}
        <Button size="sm" type="submit" disabled={!query.trim() || found.status === 'loading'}>Find page</Button>
      </form>
      {found.status === 'error' && <p className="today-message" role="alert">Could not search Notion: {found.error}</p>}
      {found.status === 'ready' && found.pages.length === 0 && <p className="today-message">Notion found no page for this title.</p>}
      {found.pages.length > 0 && (
        <ul className="today-list" aria-label="Pages found">
          {found.pages.map((p) => (
            <li key={p.id} className="today-row">
              <Button size="sm" onClick={() => check.run({ pageId: p.id })} disabled={check.status === 'loading'} ariaLabel={`Check ${p.title}`}>Check</Button>
              <span className="today-row-text">{p.title}</span>
            </li>
          ))}
        </ul>
      )}
      <CheckResult check={check} idle="Counts overdue tasks, tasks without an owner and pages not edited for 90 days, in one page and everything under it. Nothing is changed in Notion." />
    </Card>
  );
}

/** What needs care in the tools the team works in. Read-only. */
export default function SpaceHealth() {
  return <div className="today-sections"><JiraHealth /><NotionHealth /></div>;
}
