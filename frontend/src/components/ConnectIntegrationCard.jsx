import React, { useEffect, useRef, useState } from 'react';
import { Button, Card } from './ui';
import { apiFetch } from '../services/apiClient';
import logger from '../utils/logger.js';
import './ConnectIntegrationCard.css';

/** postMessage type sent by /oauth/done (see OAuthDone.jsx). */
export const OAUTH_MESSAGE_TYPE = 'emtf-oauth';

/** sessionStorage key for integrations the user chose "Not now" for in this tab. */
export const DISMISSED_KEY = 'emtf-dismissed-integrations';

function readDismissed() {
  try {
    const raw = window.sessionStorage.getItem(DISMISSED_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list : []);
  } catch (err) {
    logger.warn('Could not read dismissed integrations', { err: err.message });
    return new Set();
  }
}

function writeDismissed(set) {
  try {
    window.sessionStorage.setItem(DISMISSED_KEY, JSON.stringify([...set]));
  } catch (err) {
    logger.warn('Could not save dismissed integrations', { err: err.message });
  }
}

const joinLabels = (list) => list.map((i) => i.label).join(' and ');

/**
 * Shown under an assistant answer when the question needed an integration it could not use
 * (`meta.authRequired` from the chat API). Only blocking items show: a stored token that still
 * works needs nothing from the user here. One card per answer. "Connect" opens the provider in a
 * popup; the callback page reports back with postMessage. After the first successful connection
 * the original question is sent again once, but only for the latest answer (`canResend`), and the
 * card shrinks to one line. "Not now" hides the card for those integrations until the tab closes.
 *
 * @param {{ items: Array<{ provider: string, label: string, reason: string, blocking: boolean, authorizationUrl: string|null }>,
 *           question: string, canResend: boolean, onResend: (question: string) => void }} props
 */
export default function ConnectIntegrationCard({ items = [], question = '', canResend = false, onResend }) {
  const [state, setState] = useState({}); // provider -> 'waiting' | 'connected' | 'failed' | 'blocked_popup'
  const [dismissed, setDismissed] = useState(readDismissed);
  const resent = useRef(false);

  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data || {};
      if (data.type !== OAUTH_MESSAGE_TYPE || !items.some((i) => i.provider === data.provider)) return;
      const ok = data.outcome === 'success';
      setState((prev) => ({ ...prev, [data.provider]: ok ? 'connected' : 'failed' }));
      if (ok && canResend && !resent.current && question && typeof onResend === 'function') {
        resent.current = true;
        onResend(question);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [items, question, canResend, onResend]);

  const connect = async (item) => {
    // Open the popup synchronously on the click, so it is not blocked, then point it at a fresh URL.
    const popup = window.open('', `emtf-oauth-${item.provider}`, 'width=620,height=760');
    setState((prev) => ({ ...prev, [item.provider]: 'waiting' }));
    try {
      const res = await apiFetch(`/mcp/${item.provider}/oauth/start?return_to=chat`);
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Could not start the connection');
      if (data.status === 'authorized') {
        popup?.close();
        window.postMessage({ type: OAUTH_MESSAGE_TYPE, provider: item.provider, outcome: 'success' }, window.location.origin);
        return;
      }
      if (popup) popup.location.href = data.authorizationUrl;
      else setState((prev) => ({ ...prev, [item.provider]: 'blocked_popup' }));
    } catch (err) {
      logger.warn('Integration connect did not start', { provider: item.provider, err: err.message });
      popup?.close();
      setState((prev) => ({ ...prev, [item.provider]: 'failed' }));
    }
  };

  const visible = items.filter((i) => i.blocking && !dismissed.has(i.provider));
  if (visible.length === 0) return null;

  const connected = visible.filter((i) => state[i.provider] === 'connected');
  const pending = visible.filter((i) => state[i.provider] !== 'connected');

  if (pending.length === 0) {
    return (
      <div className="connect-integration-done" role="status">
        ✓ {joinLabels(connected)} connected
        {canResend && <span className="connect-integration-note"> · asking again…</span>}
      </div>
    );
  }

  const notNow = () => {
    const next = new Set(dismissed);
    visible.forEach((i) => next.add(i.provider));
    writeDismissed(next);
    setDismissed(next);
  };

  return (
    <Card className="connect-integration-card" padding="sm">
      <div className="connect-integration-title">This needs {joinLabels(visible)}</div>
      <ul className="connect-integration-list">
        {connected.map((item) => (
          <li key={item.provider} className="connect-integration-row">
            <span className="connect-integration-text">✓ {item.label} connected</span>
          </li>
        ))}
        {pending.map((item) => {
          const s = state[item.provider];
          if (item.reason === 'not_configured') {
            return (
              <li key={item.provider} className="connect-integration-row">
                <span className="connect-integration-text">{item.label} isn't set up yet. Ask your admin.</span>
              </li>
            );
          }
          return (
            <li key={item.provider} className="connect-integration-row">
              <span className="connect-integration-text">
                {item.reason === 'disconnected' ? `${item.label} isn't connected.` : `${item.label} sign-in expired.`}
                {s === 'failed' && <span className="connect-integration-error"> The connection didn't complete. Try again.</span>}
                {s === 'blocked_popup' && (
                  <span className="connect-integration-error">
                    {' '}The popup was blocked. <a href={item.authorizationUrl || '#'} target="_blank" rel="noopener noreferrer">Open the sign-in page</a>.
                  </span>
                )}
              </span>
              <Button size="sm" variant="primary" loading={s === 'waiting'} onClick={() => connect(item)}>
                {item.reason === 'disconnected' ? `Connect ${item.label}` : `Reconnect ${item.label}`}
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="connect-integration-footer">
        <Button size="sm" variant="ghost" onClick={notNow}>Not now</Button>
      </div>
    </Card>
  );
}
