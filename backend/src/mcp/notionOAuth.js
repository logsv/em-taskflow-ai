import { NotionOAuthProvider } from './notionOAuthProvider.js';
import { closeNotionMcp, getNotionTools } from './notion.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import settingsService from '../services/settingsService.js';
import { warn } from '../utils/logger.js';
import { recordHandledError } from '../core/safe.js';
import {
  startRemoteMcpOAuth, completeRemoteMcpOAuth, hasRemoteMcpPending, getRemoteMcpStatus, disconnectRemoteMcp,
} from './remoteMcpOAuth.js';
import { remoteMcpClient } from '../integrations/clients/RemoteMcpClient.js';

/**
 * Connect uses the zero-setup Notion MCP connection (ADR-013) unless a Notion public integration
 * (NOTION_OAUTH_CLIENT_ID + secret) is configured, in which case the existing REST flow runs.
 */
export function usesNotionOAuthApp(provider = new NotionOAuthProvider()) {
  return !!(provider.oauthConfig.clientId && provider.oauthConfig.clientSecret);
}

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startNotionOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new NotionOAuthProvider();
  if (!usesNotionOAuthApp(provider)) {
    if (await remoteMcpClient.isConnected('notion')) return { status: 'authorized', authorizationUrl: null, mode: 'remote_mcp' };
    const authorizationUrl = await startRemoteMcpOAuth('notion', { redirectUrl: provider.redirectUrl, returnTo });
    return { status: 'redirect_required', authorizationUrl, mode: 'remote_mcp' };
  }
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

export async function completeNotionOAuthFlow(code, state) {
  if (!code) {
    throw new Error('Missing authorization code');
  }

  if (await hasRemoteMcpPending('notion')) {
    const result = await completeRemoteMcpOAuth('notion', code, state, { redirectUrl: new NotionOAuthProvider().redirectUrl });
    await remoteMcpClient.closeSession('notion');
    return result;
  }

  const pending = await consumeOAuthState('notion', state);
  const provider = new NotionOAuthProvider();
  const tokens = await exchangeForPending(pending, () => provider.exchangeCodeForTokens(code));

  // Force re-init with fresh tokens and verify tools can be loaded.
  await closeNotionMcp();
  const tools = await getNotionTools();
  try {
    const mcpModule = await import('./index.js');
    if (typeof mcpModule.reconnectMCP === 'function') {
      await mcpModule.reconnectMCP();
    }
  } catch (error) {
    warn({ module: 'notionOAuth', action: 'reconnectMcp', err: error?.message }, 'Failed to reconnect MCP after Notion OAuth');
  }
  return {
    status: 'authorized',
    returnTo: pending.returnTo,
    toolCount: tools.length,
    workspaceName: tokens.workspace_name || null,
  };
}

export async function getNotionOAuthStatus() {
  const provider = new NotionOAuthProvider();
  const { status: oauthStatus, tokens } = await provider.resolveTokens();
  const pending = await getPendingOAuthState('notion');
  const cachedNotion = settingsService.getCachedSettings()?.mcp?.notion || {};
  const hasStaticToken = !!(cachedNotion.apiKey || process.env.NOTION_API_KEY);
  const oauthConnected = oauthStatus === 'connected';
  const remote = await getRemoteMcpStatus('notion').catch((e) => { recordHandledError('mcp.notionOAuth.remoteStatus', e); return null; });
  const remoteConnected = remote?.status === 'connected';

  return {
    authorized: oauthConnected || remoteConnected || hasStaticToken,
    remoteMcp: remote,
    connectMode: usesNotionOAuthApp(provider) ? 'oauth_app' : 'remote_mcp',
    oauthStatus,
    mode: oauthConnected ? 'oauth' : (hasStaticToken ? 'static_token' : 'not_configured'),
    workspaceName: oauthConnected ? (tokens.workspace_name || null) : null,
    hasRefreshToken: !!tokens?.refresh_token,
    notionToolCount: oauthConnected || hasStaticToken ? (await getNotionTools()).length : 0,
    pendingAuthorizationUrl: pending?.url || remote?.pendingAuthorizationUrl || null,
    connection: await getOAuthConnectionDetails('notion'),
  };
}

export async function disconnectNotionOAuth() {
  const provider = new NotionOAuthProvider();
  await provider.invalidateCredentials();
  const { revoked } = await disconnectRemoteMcp('notion');
  await remoteMcpClient.closeSession('notion');
  await closeNotionMcp();
  return {
    status: 'disconnected',
    authorized: false,
    revokedAtProvider: revoked,
  };
}
