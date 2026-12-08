import React, { useEffect, useRef, useState } from 'react';
import { Button, Card } from './ui';
import { apiFetch } from '../services/apiClient';
import './ConnectIntegrationCard.css';

/** postMessage type sent by /oauth/done (see OAuthDone.jsx). */
export const OAUTH_MESSAGE_TYPE = 'emtf-oauth';

const REASON_TEXT = {
  disconnected: 'is not connected',
  expired: 'needs to be reconnected',
  error: 'needs to be reconnected',
  not_configured: 'is not set up. Add its OAuth app or token in Admin → Settings.',
};

/**
 * Shown under an assistant answer for each integration the question needed but could not use
 * (`meta.authRequired` from the chat API). "Connect" opens the provider in a popup; the callback
 * page reports back with postMessage. After the first successful connection the original question
 * is sent again once, but only for the latest answer (`canResend`), never for older history.
 *
 * @param {{ items: Array<{ provider: string, label: string, reason: string, blocking: boolean, authorizationUrl: string|null }>,
 *           question: string, canResend: boolean, onResend: (question: string) => void }} props
 */
export default function ConnectIntegrationCard({ items = [], question = '', canResend = false, onResend }) {
  const [state, setState] = useState({}); // provider -> 'waiting' | 'connected' | 'failed' | 'blocked_popup'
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
    } catch {
      popup?.close();
      setState((prev) => ({ ...prev, [item.provider]: 'failed' }));
    }
  };

  if (items.length === 0) return null;

  return (
    <Card className="connect-integration-card" severity="info" padding="sm">
      <div className="connect-integration-title">Connect to get live data</div>
      <ul className="connect-integration-list">
        {items.map((item) => {
          const s = state[item.provider];
          return (
            <li key={item.provider} className="connect-integration-row">
              <span className="connect-integration-text">
                <strong>{item.label}</strong> {s === 'connected' ? 'is connected.' : REASON_TEXT[item.reason] || 'is not available.'}
                {s === 'failed' && <span className="connect-integration-error"> The connection did not complete. Try again.</span>}
                {s === 'blocked_popup' && (
                  <span className="connect-integration-error">
                    {' '}The popup was blocked. <a href={item.authorizationUrl || '#'} target="_blank" rel="noopener noreferrer">Open the sign-in page</a>.
                  </span>
                )}
              </span>
              {item.reason !== 'not_configured' && s !== 'connected' && (
                <Button size="sm" variant="primary" loading={s === 'waiting'} onClick={() => connect(item)}>
                  {item.reason === 'disconnected' ? `Connect ${item.label}` : `Reconnect ${item.label}`}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {canResend && Object.values(state).includes('connected') && (
        <div className="connect-integration-note">Asking your question again with live data…</div>
      )}
    </Card>
  );
}
