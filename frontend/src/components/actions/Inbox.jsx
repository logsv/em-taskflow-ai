import React, { useMemo } from 'react';
import { Badge, Button, Card, SectionHeader } from '../ui';
import { ExternalLink } from '../TodayPage.jsx';
import { hasAssignee } from './assignee.js';
import { buildInbox, isOpenItem } from './inbox.js';
import RiskCard from './RiskCard.jsx';
import './Inbox.css';

const SEVERITY = { CRITICAL: 'critical', WARNING: 'warning' };
const CLOSED = { COMPLETED: 'Done', DISMISSED: 'Dismissed', SNOOZED: 'Snoozed' };
const HISTORY_SHOWN = 30;

function ItemCard({ item, buttons }) {
  const state = item.status === 'SNOOZED' && item.snoozedUntil ? `Snoozed until ${new Date(item.snoozedUntil).toLocaleDateString()}` : CLOSED[item.status];
  return (
    <Card className="inbox-card" role="article" aria-label={item.title}>
      <div className="inbox-card-head">
        <Badge variant={isOpenItem(item) ? SEVERITY[item.severity] || 'info' : 'neutral'}>{state || item.severity.toLowerCase()}</Badge>
        <h3><ExternalLink url={item.externalReference?.url}>{item.title}</ExternalLink></h3>
        {item.status === 'IN_PROGRESS' && <Badge variant="info">In progress</Badge>}
      </div>
      <p>{item.description}</p>
      {isOpenItem(item) && item.suggestedAction && <p>Next step: {item.suggestedAction}</p>}
      {(item.dismissedReason || item.resolutionNotes) && <p className="inbox-muted">{item.dismissedReason || item.resolutionNotes}</p>}
      <div className="inbox-linked">
        <span>{[hasAssignee(item) ? item.assigneeName : 'Nobody assigned', item.dueDate && `due ${item.dueDate}`].filter(Boolean).join(', ')}</span>
        {buttons(item)}
      </div>
    </Card>
  );
}

/** One part of the inbox. "Loading", "could not be read" and "nothing here" are three different things. */
function Section({ title, sources, empty, note, count, onRetry, children }) {
  let message = null;
  if (sources.some((s) => s.status === 'loading')) message = <p className="inbox-muted">Loading…</p>;
  else if (sources.some((s) => s.status === 'error')) {
    message = <p className="inbox-problem" role="alert">This list could not be read, so something may be missing. <Button size="sm" onClick={onRetry}>Try again</Button></p>;
  } else if (count === 0) message = <p className="inbox-muted">{empty}</p>;
  return (
    <section aria-label={title} className="inbox-section">
      <SectionHeader size="sm" title={title} count={sources.every((s) => s.status === 'ok') ? count : undefined} />
      {message}
      {note && <p className="inbox-muted">{note}</p>}
      {children}
    </section>
  );
}

/**
 * Everything that waits for the manager: risks with their evidence and proposed message first, then
 * other open risks, action items, and what was decided before.
 */
export default function Inbox({ risks, items, channels, onAnswer, onDone, onDismiss, onDetails, onRetry }) {
  const inbox = useMemo(() => buildInbox(risks.items, items.items), [risks.items, items.items]);
  const buttons = (item) => (
    <div className="inbox-buttons">
      {isOpenItem(item) && <Button size="sm" onClick={() => onDone(item)} ariaLabel={`Mark done: ${item.title}`}>Done</Button>}
      {isOpenItem(item) && <Button size="sm" variant="ghost" onClick={() => onDismiss(item)} ariaLabel={`Dismiss: ${item.title}`}>Dismiss</Button>}
      <Button size="sm" variant="ghost" onClick={() => onDetails(item)} ariaLabel={`Details: ${item.title}`}>Details</Button>
    </div>
  );
  const riskCard = ({ risk, item }) => <RiskCard key={`risk-${risk.id}`} risk={risk} item={item} channels={channels} onAnswer={onAnswer} itemButtons={buttons} />;
  const itemCard = (item) => <ItemCard key={item.id} item={item} buttons={buttons} />;
  const missing = items.total > items.items.length ? `Only ${items.items.length} of ${items.total} action items were read, most severe first.` : null;

  return (
    <div className="inbox">
      <Section title="Waiting for your decision" sources={[risks]} count={inbox.waiting.length} onRetry={onRetry} empty="Nothing waits for your decision.">
        {inbox.waiting.map(riskCard)}
      </Section>
      {inbox.open.length > 0 && (
        <Section title="Other open risks" sources={[risks]} count={inbox.open.length}>{inbox.open.map(riskCard)}</Section>
      )}
      <Section title="Action items" sources={[items]} count={inbox.items.length} onRetry={onRetry} empty="No open action items." note={missing}>
        {inbox.items.map(itemCard)}
      </Section>
      {inbox.history.length > 0 && (
        <details className="inbox-section">
          <summary>History ({inbox.history.length > HISTORY_SHOWN ? `last ${HISTORY_SHOWN} of ${inbox.history.length}` : inbox.history.length})</summary>
          {inbox.history.slice(0, HISTORY_SHOWN).map(({ risk, item }) => (risk ? riskCard({ risk }) : itemCard(item)))}
        </details>
      )}
    </div>
  );
}
