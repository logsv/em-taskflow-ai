import axios from 'axios';
import { AppError } from '../core/errors.js';
import legacyPreferenceRepository from '../persistence/legacy/LegacyPreferenceRepository.js';
import settingsService from '../services/settingsService.js';
import {
  issueOAuthState,
  clearPendingOAuthState,
  withExpiry,
  resolveOAuthTokens,
} from './oauthShared.js';

const TOKENS_KEY = 'mcp.notion.oauth.tokens';
const AUTHORIZE_URL = 'https://api.notion.com/v1/oauth/authorize';
const TOKEN_URL = 'https://api.notion.com/v1/oauth/token';
const NOTION_VERSION = '2022-06-28';
const DEFAULT_REDIRECT_URL = 'http://localhost:4000/api/mcp/notion/oauth/callback';

/**
 * Notion public-integration OAuth. The resulting token works against api.notion.com, which is
 * what NotionClient calls. Notion does not support PKCE; the single-use `state` is the CSRF guard.
 */
export class NotionOAuthProvider {
  get oauthConfig() {
    const cached = settingsService.getCachedSettings()?.mcp?.notion?.oauth || {};
    return {
      clientId: cached.clientId || process.env.NOTION_OAUTH_CLIENT_ID || '',
      clientSecret: cached.clientSecret || process.env.NOTION_OAUTH_CLIENT_SECRET || '',
      redirectUrl: cached.redirectUrl || process.env.NOTION_OAUTH_REDIRECT_URL || DEFAULT_REDIRECT_URL,
    };
  }

  get redirectUrl() {
    return this.oauthConfig.redirectUrl || DEFAULT_REDIRECT_URL;
  }

  clientCredentials() {
    const { clientId, clientSecret } = this.oauthConfig;
    if (!clientId || !clientSecret) {
      throw new AppError('VALIDATION', 'Missing Notion OAuth Client ID or Client Secret. Configure them in Admin Settings → Notion.');
    }
    return { clientId, clientSecret };
  }

  async tokens() {
    return legacyPreferenceRepository.get(TOKENS_KEY);
  }

  async saveTokens(tokens) {
    await legacyPreferenceRepository.set(TOKENS_KEY, withExpiry(tokens));
  }

  async createAuthorizationUrl() {
    const { clientId } = this.clientCredentials();
    const { url } = await issueOAuthState('notion', (state) => {
      const authUrl = new URL(AUTHORIZE_URL);
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('owner', 'user');
      authUrl.searchParams.set('redirect_uri', this.redirectUrl);
      authUrl.searchParams.set('state', state);
      return authUrl.toString();
    });
    return url;
  }

  async requestToken(body) {
    const { clientId, clientSecret } = this.clientCredentials();
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await axios.post(TOKEN_URL, body, {
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
        'Notion-Version': NOTION_VERSION,
      },
      timeout: 8000,
    });
    if (!res.data?.access_token) {
      throw new Error('Notion OAuth token request returned invalid payload');
    }
    return res.data;
  }

  async exchangeCodeForTokens(code) {
    const tokens = await this.requestToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUrl,
    });
    await this.saveTokens(tokens);
    return tokens;
  }

  async refreshTokens(refreshToken) {
    const tokens = await this.requestToken({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    await this.saveTokens({ refresh_token: refreshToken, ...tokens });
    return this.tokens();
  }

  async resolveTokens() {
    return resolveOAuthTokens('notion', this);
  }

  async invalidateCredentials() {
    await legacyPreferenceRepository.set(TOKENS_KEY, null);
    await clearPendingOAuthState('notion');
  }
}

/** OAuth access token for NotionClient, or null when Notion OAuth is not connected. */
export async function getNotionOAuthAccessToken() {
  const { status, tokens } = await new NotionOAuthProvider().resolveTokens();
  return status === 'connected' ? tokens.access_token : null;
}
