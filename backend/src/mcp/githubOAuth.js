import { GithubOAuthProvider } from './githubOAuthProvider.js';
import { closeGithubMcp, getGithubTools } from './github.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import settingsService from '../services/settingsService.js';
import { warn } from '../utils/logger.js';

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startGithubOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new GithubOAuthProvider();
  const { status } = await provider.resolveTokens();
  if (status === 'connected') {
    return {
      status: 'authorized',
      authorizationUrl: null,
    };
  }

  const authorizationUrl = await provider.createAuthorizationUrl({ returnTo });
  return {
    status: 'redirect_required',
    authorizationUrl,
  };
}

export async function completeGithubOAuthFlow(code, state) {
  if (!code) {
    throw new Error('Missing authorization code');
  }

  const pending = await consumeOAuthState('github', state);
  const provider = new GithubOAuthProvider();
  await exchangeForPending(pending, () => provider.exchangeCodeForTokens(code, pending.codeVerifier));

  await closeGithubMcp();
  const tools = await getGithubTools();
  try {
    const mcpModule = await import('./index.js');
    if (typeof mcpModule.reconnectMCP === 'function') {
      await mcpModule.reconnectMCP();
    }
  } catch (error) {
    warn({ module: 'githubOAuth', action: 'reconnectMcp', err: error?.message }, 'Failed to reconnect MCP after GitHub OAuth');
  }
  return {
    status: 'authorized',
    returnTo: pending.returnTo,
    toolCount: tools.length,
  };
}

export async function getGithubOAuthStatus() {
  const provider = new GithubOAuthProvider();
  const { status: oauthStatus, tokens } = await provider.resolveTokens();
  const pending = await getPendingOAuthState('github');
  const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
  const hasStaticToken = !!(cachedGithub.token || process.env.GITHUB_TOKEN);
  const oauthConnected = oauthStatus === 'connected';

  return {
    authorized: oauthConnected || hasStaticToken,
    oauthStatus,
    mode: oauthConnected ? 'oauth' : (hasStaticToken ? 'static_token' : 'not_configured'),
    hasRefreshToken: !!tokens?.refresh_token,
    githubToolCount: oauthConnected || hasStaticToken ? (await getGithubTools()).length : 0,
    pendingAuthorizationUrl: pending?.url || null,
    connection: await getOAuthConnectionDetails('github'),
  };
}

export async function disconnectGithubOAuth() {
  const provider = new GithubOAuthProvider();
  const revoked = await provider.revokeGrant();
  await provider.invalidateCredentials();
  await closeGithubMcp();
  return {
    status: 'disconnected',
    authorized: false,
    revokedAtProvider: revoked,
  };
}
