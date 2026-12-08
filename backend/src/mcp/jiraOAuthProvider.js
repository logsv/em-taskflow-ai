import axios from 'axios';
import { getMcpConfig } from '../config.js';
import { AppError } from '../core/errors.js';
import settingsService from '../services/settingsService.js';
import { info, warn } from '../utils/logger.js';
import oauthStore from './oauthStore.js';
import {
  issueOAuthState,
  generateCodeVerifier,
  generateCodeChallenge,
  withExpiry,
  resolveOAuthTokens,
} from './oauthShared.js';

const PROVIDER = 'jira';
export const NO_ACCESSIBLE_RESOURCES = 'no_accessible_resources';
const RESOURCE_RETRY_MS = 5 * 60 * 1000;
let lastResourceRetryAt = 0;
const TOKEN_URL = 'https://auth.atlassian.com/oauth/token';
const DEFAULT_REDIRECT_URL = 'http://localhost:4000/api/mcp/jira/oauth/callback';
const DEFAULT_SCOPE = 'read:jira-work read:jira-user offline_access';

export function getJiraMcpUrl() {
  const mcpConfig = getMcpConfig();
  return process.env.JIRA_MCP_URL || mcpConfig.jira?.mcpUrl || 'https://mcp.atlassian.com/v1/mcp/authv2';
}

export class JiraOAuthProvider {
  get oauthConfig() {
    const cached = settingsService.getCachedSettings()?.mcp?.jira?.oauth || {};
    const mcpConfig = getMcpConfig().jira?.oauth || {};
    return {
      clientId: cached.clientId || process.env.JIRA_OAUTH_CLIENT_ID || mcpConfig.clientId || '',
      clientSecret: cached.clientSecret || process.env.JIRA_OAUTH_CLIENT_SECRET || mcpConfig.clientSecret || '',
      redirectUrl: cached.redirectUrl || process.env.JIRA_OAUTH_REDIRECT_URL || mcpConfig.redirectUrl || DEFAULT_REDIRECT_URL,
      scope: cached.scope || mcpConfig.scope || DEFAULT_SCOPE,
    };
  }

  get redirectUrl() {
    return this.oauthConfig.redirectUrl || DEFAULT_REDIRECT_URL;
  }

  async clientInformation() {
    if (this.oauthConfig.clientId) {
      return {
        client_id: this.oauthConfig.clientId,
        ...(this.oauthConfig.clientSecret ? { client_secret: this.oauthConfig.clientSecret } : {}),
        redirect_uris: [this.redirectUrl],
        scope: this.oauthConfig.scope,
      };
    }

    return null;
  }

  async tokens() {
    return oauthStore.getTokens(PROVIDER);
  }

  /** Atlassian sites this token can reach; [] when the request fails (the failure is logged). */
  async fetchAccessibleResources(accessToken) {
    try {
      const res = await axios.get('https://api.atlassian.com/oauth/token/accessible-resources', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        timeout: 5000,
      });
      const resources = Array.isArray(res.data) ? res.data : [];
      info({ module: 'jiraOAuthProvider', action: 'fetchAccessibleResources', resourceCount: resources.length }, `Atlassian OAuth: Resolved ${resources.length} accessible Cloud resource(s)`);
      return resources;
    } catch (err) {
      warn({ module: 'jiraOAuthProvider', action: 'fetchAccessibleResources', statusCode: err?.response?.status, err: err?.message }, 'Failed to fetch Atlassian accessible resources');
      return [];
    }
  }

  async getAccessibleResources() {
    return oauthStore.getResources(PROVIDER);
  }

  /**
   * Fetch the site list again when a connected token has none (e.g. the call failed at connect
   * time). Marks the connection as `error` when Atlassian still returns no site.
   */
  async ensureAccessibleResources(accessToken) {
    const stored = await this.getAccessibleResources();
    if (stored.length > 0) return stored;
    // Do not call Atlassian on every tool call while it keeps returning no site.
    if (Date.now() - lastResourceRetryAt < RESOURCE_RETRY_MS) return [];
    lastResourceRetryAt = Date.now();
    const resources = await this.fetchAccessibleResources(accessToken);
    await oauthStore.updateMeta(PROVIDER, resources.length > 0
      ? { resources, status: 'connected', lastError: null }
      : { status: 'error', lastError: NO_ACCESSIBLE_RESOURCES });
    return resources;
  }

  /** @param {{ returnTo?: 'admin'|'chat' }} [opts] where the callback should send the user back */
  async createAuthorizationUrl({ returnTo = 'admin' } = {}) {
    const clientInfo = await this.clientInformation();
    const clientId = clientInfo?.client_id || this.oauthConfig.clientId;
    if (!clientId) {
      throw new AppError('VALIDATION', 'Missing Atlassian OAuth Client ID. Configure JIRA_OAUTH_CLIENT_ID in settings or environment.');
    }

    const codeVerifier = generateCodeVerifier();
    const { url } = await issueOAuthState('jira', (state) => {
      const authUrl = new URL('https://auth.atlassian.com/authorize');
      authUrl.searchParams.set('audience', 'api.atlassian.com');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('scope', this.oauthConfig.scope || DEFAULT_SCOPE);
      authUrl.searchParams.set('redirect_uri', this.redirectUrl);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('code_challenge', generateCodeChallenge(codeVerifier));
      authUrl.searchParams.set('code_challenge_method', 'S256');
      return authUrl.toString();
    }, { codeVerifier, returnTo });
    return url;
  }

  async clientCredentials() {
    const clientInfo = await this.clientInformation();
    const clientId = clientInfo?.client_id || this.oauthConfig.clientId;
    const clientSecret = clientInfo?.client_secret || this.oauthConfig.clientSecret;
    if (!clientId) {
      throw new Error('Missing Atlassian OAuth Client ID');
    }
    return { clientId, clientSecret };
  }

  async exchangeCodeForTokens(code, codeVerifier) {
    const { clientId, clientSecret } = await this.clientCredentials();
    const payload = {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: this.redirectUrl,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    };

    const res = await axios.post(TOKEN_URL, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 8000,
    });

    const tokens = res.data;
    if (!tokens || !tokens.access_token) {
      throw new Error('Atlassian OAuth token exchange returned invalid payload');
    }

    // Tokens are stored even without a site, so a later call can retry the site lookup.
    const resources = await this.fetchAccessibleResources(tokens.access_token);
    lastResourceRetryAt = 0;
    await oauthStore.saveTokens(PROVIDER, withExpiry(tokens), resources.length > 0
      ? { resources }
      : { resources: [], status: 'error', lastError: NO_ACCESSIBLE_RESOURCES });
    if (resources.length === 0) {
      throw new AppError('INTEGRATION_UNAVAILABLE', 'Atlassian returned no Jira site for this account. Check the app is installed on your Jira Cloud site, then connect again.');
    }
    return tokens;
  }

  /** Token endpoint call only; oauthShared stores the result. Atlassian rotates refresh tokens. */
  async requestRefresh(refreshToken) {
    const { clientId, clientSecret } = await this.clientCredentials();
    const res = await axios.post(TOKEN_URL, {
      grant_type: 'refresh_token',
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      refresh_token: refreshToken,
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 8000,
    });

    if (!res.data?.access_token) {
      throw new Error('Atlassian OAuth refresh returned invalid payload');
    }
    return res.data;
  }

  /** Usable tokens (refreshed if needed) and their status. */
  async resolveTokens() {
    return resolveOAuthTokens(PROVIDER, this);
  }

  async invalidateCredentials() {
    await oauthStore.clear(PROVIDER);
  }
}

/**
 * OAuth access for JiraClient: Bearer token plus the api.atlassian.com base URL of the connected
 * site. `status` is 'error' when the token reaches no Jira site.
 * @param {string} [preferredSiteUrl] the configured Jira site, used to pick among several sites
 * @returns {Promise<{ status: 'connected'|'expired'|'disconnected'|'error', accessToken?: string, baseUrl?: string, siteUrl?: string }>}
 */
export async function getJiraOAuthAccess(preferredSiteUrl = '') {
  const provider = new JiraOAuthProvider();
  const { status, tokens } = await provider.resolveTokens();
  if (status !== 'connected') return { status };

  const resources = await provider.ensureAccessibleResources(tokens.access_token);
  const normalize = (u) => String(u || '').replace(/\/$/, '').toLowerCase();
  const site = (Array.isArray(resources) ? resources : [])
    .find((r) => preferredSiteUrl && normalize(r.url) === normalize(preferredSiteUrl)) || resources?.[0];
  if (!site?.id) return { status: 'error' };

  return {
    status: 'connected',
    accessToken: tokens.access_token,
    baseUrl: `https://api.atlassian.com/ex/jira/${site.id}`,
    siteUrl: site.url,
  };
}
