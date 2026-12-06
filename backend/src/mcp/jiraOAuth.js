import { JiraOAuthProvider, getJiraMcpUrl } from './jiraOAuthProvider.js';
import { closeJiraMcp, getJiraTools } from './jira.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import { getMcpConfig } from '../config.js';
import settingsService from '../services/settingsService.js';
import { warn } from '../utils/logger.js';
import { recordHandledError } from '../core/safe.js';

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startJiraOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new JiraOAuthProvider();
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

export async function completeJiraOAuthFlow(code, state) {
  if (!code) {
    throw new Error('Missing authorization code');
  }

  const pending = await consumeOAuthState('jira', state);
  const provider = new JiraOAuthProvider();
  await exchangeForPending(pending, () => provider.exchangeCodeForTokens(code, pending.codeVerifier));
  await closeJiraMcp();
  const tools = await getJiraTools();

  try {
    const mcpModule = await import('./index.js');
    if (typeof mcpModule.reconnectMCP === 'function') {
      await mcpModule.reconnectMCP();
    }
  } catch (error) {
    warn({ module: 'jiraOAuth', action: 'reconnectMcp', err: error?.message }, 'Failed to reconnect MCP after Jira OAuth');
  }

  return {
    status: 'authorized',
    returnTo: pending.returnTo,
    toolCount: tools.length,
    resources: await provider.getAccessibleResources(),
  };
}

export async function getJiraOAuthStatus() {
  const provider = new JiraOAuthProvider();
  const { status: oauthStatus } = await provider.resolveTokens();
  const jiraConfig = getMcpConfig().jira || {};
  const cachedJira = settingsService.getCachedSettings()?.mcp?.jira || {};
  const hasStaticToken = !!(cachedJira.apiToken || jiraConfig.apiToken || process.env.JIRA_API_TOKEN);
  const resources = await provider.getAccessibleResources();
  const pending = await getPendingOAuthState('jira');
  // A token that reaches no Jira site cannot serve calls (see getJiraOAuthAccess).
  const oauthConnected = oauthStatus === 'connected' && Array.isArray(resources) && resources.length > 0;

  let jiraToolCount = 0;
  if (oauthConnected || hasStaticToken) {
    try {
      const tools = await getJiraTools();
      jiraToolCount = tools.length;
    } catch (error) {
      recordHandledError('mcp.jiraOAuth.status', error);
    }
  }

  return {
    authorized: oauthConnected || (hasStaticToken && jiraToolCount > 0),
    oauthStatus: oauthStatus === 'connected' && !oauthConnected ? 'error' : oauthStatus,
    mode: oauthConnected ? 'oauth_mcp' : (hasStaticToken ? 'static_api_token' : 'offline_snapshot'),
    mcpUrl: getJiraMcpUrl(),
    resources: Array.isArray(resources) ? resources : [],
    toolCount: jiraToolCount,
    pendingAuthorizationUrl: pending?.url || null,
    connection: await getOAuthConnectionDetails('jira'),
  };
}

export async function disconnectJiraOAuth() {
  const provider = new JiraOAuthProvider();
  await provider.invalidateCredentials();
  await closeJiraMcp();
  return {
    status: 'disconnected',
    authorized: false,
  };
}
