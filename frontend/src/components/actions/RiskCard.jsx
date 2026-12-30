import React, { useState } from 'react';
import { Badge, Button, Card } from '../ui';
import { ExternalLink } from '../TodayPage.jsx';
import { causeText, decisionText, isOpenItem, isWaiting } from './inbox.js';
import SlackText from './SlackText.jsx';

const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The message to approve. The channel and the final text are visible before anything is sent. */
function Proposal({ risk, channels, onAnswer }) {
  const [message, setMessage] = useState(risk.draftMessage);
  const [channel, setChannel] = useState(risk.channel);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(null); // 'approve' | 'dismiss'
  const [problem, setProblem] = useState(null);

  const run = async (kind) => {
    setBusy(kind);
    setProblem(null);
    setProblem(await onAnswer(risk, { approve: kind === 'approve', message, channel }));
    setBusy(null);
  };

  return (
    <div className="inbox-proposal">
      <p className="inbox-label">Message to {channel}</p>
      <SlackText text={message} />
      {editing && (
        <div className="inbox-edit">
          <label htmlFor={`channel-${risk.id}`}>Channel</label>
          <select id={`channel-${risk.id}`} value={channel} disabled={Boolean(busy)} onChange={(e) => setChannel(e.target.value)}>
            {[...new Set([risk.channel, ...channels])].map((name) => <option key={name}>{name}</option>)}
          </select>
          <label htmlFor={`message-${risk.id}`}>Text</label>
          <textarea id={`message-${risk.id}`} rows={5} value={message} disabled={Boolean(busy)} onChange={(e) => setMessage(e.target.value)} />
        </div>
      )}
      {problem && <p className="inbox-problem" role="alert">{problem}</p>}
      <div className="inbox-buttons">
        <Button variant="primary" size="sm" loading={busy === 'approve'} disabled={Boolean(busy) || !message.trim()} onClick={() => run('approve')}>
          {busy === 'approve' ? 'Sending…' : `Send to ${channel}`}
        </Button>
        <Button size="sm" disabled={Boolean(busy)} onClick={() => setEditing(!editing)}>{editing ? 'Close editor' : 'Edit'}</Button>
        <Button variant="ghost" size="sm" loading={busy === 'dismiss'} disabled={Boolean(busy)} onClick={() => run('dismiss')}>Dismiss, send nothing</Button>
      </div>
    </div>
  );
}

/** One risk with its evidence, and either the message to decide on or what became of it. */
export default function RiskCard({ risk, item, channels = [], onAnswer, itemButtons }) {
  const { finding } = risk;
  const result = decisionText(risk);
  const message = risk.sentMessage || risk.draftMessage;
  return (
    <Card className="inbox-card" role="article" aria-label={`${risk.ruleTitle}: ${risk.title}`}>
      <div className="inbox-card-head">
        <Badge variant={risk.clearedAt ? 'success' : 'critical'}>{risk.ruleTitle}</Badge>
        <h3><ExternalLink url={risk.recordUrl}>{risk.recordId}</ExternalLink> {risk.title}</h3>
      </div>
      <p>{risk.description}</p>
      <dl className="inbox-facts">
        <dt>Rule</dt><dd>{risk.ruleText}</dd>
        {risk.ownerName && <><dt>Owner</dt><dd>{risk.ownerName}</dd></>}
        <dt>Cause</dt><dd>{causeText(finding)}</dd>
        {finding?.records.length > 0 && (
          <><dt>Evidence</dt><dd>{finding.records.map((r, i) => <React.Fragment key={r.id}>{i > 0 && ', '}<ExternalLink url={r.url}>{r.id}</ExternalLink></React.Fragment>)}</dd></>
        )}
        {finding?.unread.length > 0 && <><dt>Could not be read</dt><dd>{finding.unread.join(', ')}</dd></>}
        {finding?.nextStep && <><dt>Next step</dt><dd>{finding.nextStep}</dd></>}
        <dt>Data read</dt><dd>{when(risk.readAt)}</dd>
      </dl>
      {risk.outcome === 'NOT_CHECKED' && <p className="inbox-problem">Could not be checked on {when(risk.checkedAt)}, so it may have changed since.</p>}
      {risk.clearedAt && <p className="inbox-result">The problem was gone on {when(risk.clearedAt)}.</p>}
      {result && <p className="inbox-result">{result} <span className="inbox-muted">{when(risk.decidedAt)}</span></p>}
      {isWaiting(risk) && <Proposal risk={risk} channels={channels} onAnswer={onAnswer} />}
      {!isWaiting(risk) && message && (
        <details><summary>{risk.sentMessage ? 'Message sent' : 'Drafted message'}</summary><SlackText text={message} /></details>
      )}
      {!message && !risk.clearedAt && <p className="inbox-muted">No message is proposed yet. The next audit tries again.</p>}
      {item && (
        <div className="inbox-linked">
          <span>Also an action item{isOpenItem(item) ? '' : ` (${item.status.toLowerCase()})`}</span>
          {itemButtons(item)}
        </div>
      )}
    </Card>
  );
}
