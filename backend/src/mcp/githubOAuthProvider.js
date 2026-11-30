import axios from 'axios';
import { AppError } from '../core/errors.js';
import legacyPreferenceRepository from '../persistence/legacy/LegacyPreferenceRepository.js';
import settingsService from '../services/settingsService.js';
import {
  issueOAuthState,
  clearPendingOAuthState,
  generateCodeVerifier,
  generateCodeChallenge,
  withExpiry,
  resolveOAuthTokens,
} from './oauthShared.js';

const TOKENS_KEY = 'mcp.github.oauth.tokens';
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_REDIRECT_URL = 'http://localhost:4000/api/mcp/github/oauth/callback';
// OAuth Apps have no read-only repo scope; `repo` is needed to read private repositories.
const DEFAULT_SCOPE = 'repo read:org read:user';

/**
 * GitHub OAuth App flow (authorization code + PKCE). The resulting user token is used by
 * GitHubClient against api.github.com in place of a personal access token.
 */
export class GithubOAuthProvider {
  get oauthConfig() {
    const cached = settingsService.getCachedSettings()?.mcp?.github?.oauth || {};
    return {
      clientId: cached.clientId || process.env.GITHUB_OAUTH_CLIENT_ID || '',
      clientSecret: cached.clientSecret || process.env.GITHUB_OAUTH_CLIENT_SECRET || '',
      redirectUrl: cached.redirectUrl || process.env.GITHUB_OAUTH_REDIRECT_URL || DEFAULT_REDIRECT_URL,
      scope: cached.scope || process.env.GITHUB_OAUTH_SCOPE || DEFAULT_SCOPE,
    };
  }

  get redirectUrl() {
    return this.oauthConfig.redirectUrl || DEFAULT_REDIRECT_URL;
  }

  clientCredentials() {
    const { clientId, clientSecret } = this.oauthConfig;
    if (!clientId || !clientSecret) {
      throw new AppError('VALIDATION', 'Missing GitHub OAuth App Client ID or Client Secret. Configure them in Admin Settings → GitHub.');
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
    const codeVerifier = generateCodeVerifier();
    const { url } = await issueOAuthState('github', (state) => {
      const authUrl = new URL(AUTHORIZE_URL);
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', this.redirectUrl);
      authUrl.searchParams.set('scope', this.oauthConfig.scope || DEFAULT_SCOPE);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('allow_signup', 'false');
      authUrl.searchParams.set('code_challenge', generateCodeChallenge(codeVerifier));
      authUrl.searchParams.set('code_challenge_method', 'S256');
      return authUrl.toString();
    }, { codeVerifier });
    return url;
  }

  /** GitHub answers token errors with HTTP 200 and an `error` field, so check the body. */
  async requestToken(params) {
    const { clientId, clientSecret } = this.clientCredentials();
    const res = await axios.post(TOKEN_URL, {
      client_id: clientId,
      client_secret: clientSecret,
      ...params,
    }, {
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      timeout: 8000,
    });
    if (res.data?.error || !res.data?.access_token) {
      const code = typeof res.data?.error === 'string' ? res.data.error : 'invalid_response';
      const err = new Error(`GitHub OAuth token request failed: ${code}`);
      err.code = 'OAUTH_TOKEN_ERROR';
      throw err;
    }
    return res.data;
  }

  async exchangeCodeForTokens(code, codeVerifier) {
    const tokens = await this.requestToken({
      code,
      redirect_uri: this.redirectUrl,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });
    await this.saveTokens(tokens);
    return tokens;
  }

  /** Only issued when the app has expiring user tokens enabled. */
  async refreshTokens(refreshToken) {
    const tokens = await this.requestToken({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    await this.saveTokens({ refresh_token: refreshToken, ...tokens });
    return this.tokens();
  }

  async resolveTokens() {
    return resolveOAuthTokens('github', this);
  }

  async invalidateCredentials() {
    await legacyPreferenceRepository.set(TOKENS_KEY, null);
    await clearPendingOAuthState('github');
  }
}

/** OAuth access token for GitHubClient, or null when GitHub OAuth is not connected. */
export async function getGithubOAuthAccessToken() {
  const { status, tokens } = await new GithubOAuthProvider().resolveTokens();
  return status === 'connected' ? tokens.access_token : null;
}
