import React, { useEffect, useMemo } from 'react';
import { OAUTH_MESSAGE_TYPE } from './ConnectIntegrationCard';
import './ConnectIntegrationCard.css';

const PROVIDERS = { jira: 'Jira', github: 'GitHub', notion: 'Notion' };

/** Reads `?provider=github&github_oauth=success|error&reason=...` set by the backend OAuth callback. */
export function readOAuthDone(search) {
  const params = new URLSearchParams(search);
  const provider = params.get('provider');
  if (!PROVIDERS[provider]) return null;
  const outcome = params.get(`${provider}_oauth`) === 'success' ? 'success' : 'error';
  return { provider, label: PROVIDERS[provider], outcome, reason: outcome === 'error' ? (params.get('reason') || 'unknown') : null };
}

/**
 * /oauth/done: the page a chat-started OAuth connection returns to (inside the popup).
 * Tells the chat window how it went, then closes. Shows a message if it was opened without a chat window.
 */
export default function OAuthDone() {
  const result = useMemo(() => readOAuthDone(window.location.search), []);

  useEffect(() => {
    if (!result || !window.opener) return;
    window.opener.postMessage({ type: OAUTH_MESSAGE_TYPE, ...result }, window.location.origin);
    const t = setTimeout(() => window.close(), 600);
    return () => clearTimeout(t);
  }, [result]);

  let text = 'This page is used to finish connecting an integration. You can close it.';
  if (result?.outcome === 'success') text = `${result.label} is connected. You can close this window.`;
  if (result?.outcome === 'error') text = `${result.label} was not connected (${result.reason.replace(/_/g, ' ')}). Close this window and try again from the chat.`;

  return <div className="oauth-done" role="status">{text}</div>;
}
