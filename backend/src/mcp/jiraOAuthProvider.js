import axios from 'axios';
import { getMcpConfig } from '../config.js';
import { AppError } from '../core/errors.js';
import legacyPreferenceRepository from '../persistence/legacy/LegacyPreferenceRepository.js';
import settingsService from '../services/settingsService.js';
import { info, warn } from '../utils/logger.js';
import {
  issueOAuthState,
  clearPendingOAuthState,
  generateCodeVerifier,
  generateCodeChallenge,
  withExpiry,
  resolveOAuthTokens,
} from './oauthShared.js';

const TOKENS_KEY = 'mcp.jira.oauth.tokens';
const CLIENT_INFO_KEY = 'mcp.jira.oauth.clientInfo';
const ACCESSIBLE_RESOURCES_KEY = 'mcp.jira.oauth.accessibleResources';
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
    const stored = await legacyPreferenceRepository.get(CLIENT_INFO_KEY);
    if (stored?.client_id) {
      return stored;
    }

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
    return legacyPreferenceRepository.get(TOKENS_KEY);
  }

  async saveTokens(tokens, { fetchResources = true } = {}) {
    await legacyPreferenceRepository.set(TOKENS_KEY, withExpiry(tokens));
    if (tokens?.access_token && fetchResources) {
      await this.fetchAndSaveAccessibleResources(tokens.access_token);
    }
  }

  async fetchAndSaveAccessibleResources(accessToken) {
    try {
      const res = await axios.get('https://api.atlassian.com/oauth/token/accessible-resources', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        timeout: 5000,
      });

      const resources = Array.isArray(res.data) ? res.data : [];
      if (resources.length > 0) {
        await legacyPreferenceRepository.set(ACCESSIBLE_RESOURCES_KEY, resources);
        info({ module: 'jiraOAuthProvider', action: 'fetchAndSaveAccessibleResources', resourceCount: resources.length }, `Atlassian OAuth: Resolved ${resources.length} accessible Cloud resource(s)`);
      }
      return resources;
    } catch (err) {
      warn({ module: 'jiraOAuthProvider', action: 'fetchAndSaveAccessibleResourcesFallback', statusCode: err?.response?.status, err: err?.message }, 'Failed to fetch Atlassian accessible resources');
      return [];
    }
  }

  async getAccessibleResources() {
    return (await legacyPreferenceRepository.get(ACCESSIBLE_RESOURCES_KEY)) || [];
  }

  async createAuthorizationUrl() {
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
    }, { codeVerifier });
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

    await this.saveTokens(tokens);
    return tokens;
  }

  /** Atlassian rotates refresh tokens: the response carries the new one. */
  async refreshTokens(refreshToken) {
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
    const tokens = { refresh_token: refreshToken, ...res.data };
    await this.saveTokens(tokens, { fetchResources: false });
    return this.tokens();
  }

  /** Usable tokens (refreshed if needed) and their status. */
  async resolveTokens() {
    return resolveOAuthTokens('jira', this);
  }

  async invalidateCredentials() {
    await legacyPreferenceRepository.set(TOKENS_KEY, null);
    await legacyPreferenceRepository.set(ACCESSIBLE_RESOURCES_KEY, null);
    await clearPendingOAuthState('jira');
  }
}

/**
 * OAuth access for JiraClient: Bearer token plus the api.atlassian.com base URL of the
 * connected site. Returns null when Jira OAuth is not connected (static API token is used).
 * @param {string} [preferredSiteUrl] the configured Jira site, used to pick among several sites
 */
export async function getJiraOAuthAccess(preferredSiteUrl = '') {
  const provider = new JiraOAuthProvider();
  const { status, tokens } = await provider.resolveTokens();
  if (status !== 'connected') return null;

  const resources = await provider.getAccessibleResources();
  if (!Array.isArray(resources) || resources.length === 0) return null;
  const normalize = (u) => String(u || '').replace(/\/$/, '').toLowerCase();
  const site = resources.find((r) => preferredSiteUrl && normalize(r.url) === normalize(preferredSiteUrl)) || resources[0];
  if (!site?.id) return null;

  return {
    accessToken: tokens.access_token,
    baseUrl: `https://api.atlassian.com/ex/jira/${site.id}`,
    siteUrl: site.url,
  };
}
