import { NotionOAuthProvider } from './notionOAuthProvider.js';
import { closeNotionMcp, getNotionTools } from './notion.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import settingsService from '../services/settingsService.js';
import { warn } from '../utils/logger.js';

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startNotionOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new NotionOAuthProvider();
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

  return {
    authorized: oauthConnected || hasStaticToken,
    oauthStatus,
    mode: oauthConnected ? 'oauth' : (hasStaticToken ? 'static_token' : 'not_configured'),
    workspaceName: oauthConnected ? (tokens.workspace_name || null) : null,
    hasRefreshToken: !!tokens?.refresh_token,
    notionToolCount: oauthConnected || hasStaticToken ? (await getNotionTools()).length : 0,
    pendingAuthorizationUrl: pending?.url || null,
    connection: await getOAuthConnectionDetails('notion'),
  };
}

export async function disconnectNotionOAuth() {
  const provider = new NotionOAuthProvider();
  await provider.invalidateCredentials();
  await closeNotionMcp();
  return {
    status: 'disconnected',
    authorized: false,
  };
}
