import { GoogleOAuthProvider } from './googleOAuthProvider.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import { googleCalendarClient } from '../integrations/clients/GoogleCalendarClient.js';

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startGoogleOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new GoogleOAuthProvider();
  const { status } = await provider.resolveTokens();
  if (status === 'connected') return { status: 'authorized', authorizationUrl: null };
  const authorizationUrl = await provider.createAuthorizationUrl({ returnTo });
  return { status: 'redirect_required', authorizationUrl };
}

export async function completeGoogleOAuthFlow(code, state) {
  if (!code) throw new Error('Missing authorization code');
  const pending = await consumeOAuthState('google', state);
  const provider = new GoogleOAuthProvider();
  const tokens = await exchangeForPending(pending, () => provider.exchangeCodeForTokens(code, pending.codeVerifier));
  return { status: 'authorized', returnTo: pending.returnTo, scope: tokens.scope || null };
}

export async function getGoogleOAuthStatus() {
  const provider = new GoogleOAuthProvider();
  const { status: oauthStatus, tokens } = await provider.resolveTokens();
  const pending = await getPendingOAuthState('google');
  const hasApiKey = !!googleCalendarClient.getCredentials().apiKey;
  const oauthConnected = oauthStatus === 'connected';
  const { clientId, clientSecret } = provider.oauthConfig;
  return {
    authorized: oauthConnected || hasApiKey,
    oauthStatus,
    mode: hasApiKey ? 'api_key' : (oauthConnected ? 'oauth' : 'not_configured'),
    oauthClientConfigured: !!(clientId && clientSecret),
    hasRefreshToken: !!tokens?.refresh_token,
    pendingAuthorizationUrl: pending?.url || null,
    connection: await getOAuthConnectionDetails('google'),
  };
}

export async function disconnectGoogleOAuth() {
  const provider = new GoogleOAuthProvider();
  const revoked = await provider.revoke();
  await provider.invalidateCredentials();
  return { status: 'disconnected', authorized: false, revokedAtProvider: revoked };
}
