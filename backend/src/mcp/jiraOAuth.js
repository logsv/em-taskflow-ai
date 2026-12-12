import { JiraOAuthProvider, getJiraMcpUrl } from './jiraOAuthProvider.js';
import { closeJiraMcp, getJiraTools } from './jira.js';
import { consumeOAuthState, exchangeForPending, getPendingOAuthState, getOAuthConnectionDetails } from './oauthShared.js';
import { getMcpConfig } from '../config.js';
import settingsService from '../services/settingsService.js';
import { warn } from '../utils/logger.js';
import { recordHandledError } from '../core/safe.js';
import {
  startRemoteMcpOAuth, completeRemoteMcpOAuth, hasRemoteMcpPending, getRemoteMcpStatus, disconnectRemoteMcp,
} from './remoteMcpOAuth.js';
import { remoteMcpClient } from '../integrations/clients/RemoteMcpClient.js';

/**
 * Connect uses the zero-setup Atlassian MCP connection (ADR-013) unless an Atlassian OAuth app
 * (JIRA_OAUTH_CLIENT_ID) is configured, in which case the existing 3LO REST flow runs.
 */
export function usesJiraOAuthApp(provider = new JiraOAuthProvider()) {
  return !!provider.oauthConfig.clientId;
}

/** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
export async function startJiraOAuthFlow({ returnTo = 'admin' } = {}) {
  const provider = new JiraOAuthProvider();
  if (!usesJiraOAuthApp(provider)) {
    if (await remoteMcpClient.isConnected('jira')) return { status: 'authorized', authorizationUrl: null, mode: 'remote_mcp' };
    const authorizationUrl = await startRemoteMcpOAuth('jira', { redirectUrl: provider.redirectUrl, returnTo });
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

export async function completeJiraOAuthFlow(code, state) {
  if (!code) {
    throw new Error('Missing authorization code');
  }

  if (await hasRemoteMcpPending('jira')) {
    const result = await completeRemoteMcpOAuth('jira', code, state, { redirectUrl: new JiraOAuthProvider().redirectUrl });
    await remoteMcpClient.closeSession('jira');
    return result;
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

  const remote = await getRemoteMcpStatus('jira').catch((e) => { recordHandledError('mcp.jiraOAuth.remoteStatus', e); return null; });
  const remoteConnected = remote?.status === 'connected';

  return {
    authorized: oauthConnected || remoteConnected || (hasStaticToken && jiraToolCount > 0),
    remoteMcp: remote,
    connectMode: usesJiraOAuthApp(provider) ? 'oauth_app' : 'remote_mcp',
    oauthStatus: oauthStatus === 'connected' && !oauthConnected ? 'error' : oauthStatus,
    mode: oauthConnected ? 'oauth_mcp' : (hasStaticToken ? 'static_api_token' : 'offline_snapshot'),
    mcpUrl: getJiraMcpUrl(),
    resources: Array.isArray(resources) ? resources : [],
    toolCount: jiraToolCount,
    pendingAuthorizationUrl: pending?.url || remote?.pendingAuthorizationUrl || null,
    connection: await getOAuthConnectionDetails('jira'),
  };
}

export async function disconnectJiraOAuth() {
  const provider = new JiraOAuthProvider();
  await provider.invalidateCredentials();
  const { revoked } = await disconnectRemoteMcp('jira');
  await remoteMcpClient.closeSession('jira');
  await closeJiraMcp();
  return {
    status: 'disconnected',
    authorized: false,
    revokedAtProvider: revoked,
    // Atlassian 3LO grants have no revoke endpoint: the owner removes the app under their Atlassian account.
    note: revoked ? null : 'If you connected with an Atlassian OAuth app, also remove it under Atlassian account settings → Connected apps.',
  };
}
