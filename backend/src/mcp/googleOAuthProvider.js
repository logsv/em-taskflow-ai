import axios from 'axios';
import { AppError } from '../core/errors.js';
import oauthStore from './oauthStore.js';
import {
  issueOAuthState,
  generateCodeVerifier,
  generateCodeChallenge,
  withExpiry,
  resolveOAuthTokens,
  describeOAuthError,
} from './oauthShared.js';
import { recordHandledError } from '../core/safe.js';
import { info } from '../utils/logger.js';

const PROVIDER = 'google';
const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DEFAULT_REDIRECT_URL = 'http://localhost:4000/api/v1/mcp/google/oauth/callback';
// Read-only by default. Event creation (behind human approval) needs calendar.events: set GOOGLE_OAUTH_SCOPE.
const DEFAULT_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

const CLIENT_KEY = 'google_client';

/** @returns {Promise<{ clientId: string, clientSecret: string } | null>} the stored OAuth client */
export async function getGoogleOAuthClient() {
  const stored = await oauthStore.getTokens(CLIENT_KEY);
  return stored?.client_id ? { clientId: stored.client_id, clientSecret: stored.access_token } : null;
}

export async function saveGoogleOAuthClient({ clientId, clientSecret }) {
  await oauthStore.saveTokens(CLIENT_KEY, { access_token: clientSecret, client_id: clientId }, { status: 'registered' });
}

/** Copy the client from .env into the database when none is stored. It is never read from .env after that. */
export async function importGoogleOAuthClientFromEnv() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret || await oauthStore.getRecord(CLIENT_KEY)) return false;
  await saveGoogleOAuthClient({ clientId, clientSecret });
  info({ module: 'googleOAuth', action: 'importClient' }, 'Imported the Google OAuth client from .env into the database');
  return true;
}

/**
 * Google OAuth 2.0 for a web server app (authorization code + PKCE, offline access).
 * The client comes from a one-time Google Cloud OAuth client (see docs/mcp-integrations/auth-setup.md),
 * stored encrypted in integration_credentials under `google_client`. GoogleCalendarClient uses the
 * token when no API key is set.
 */
export class GoogleOAuthProvider {
  get oauthConfig() {
    return {
      redirectUrl: process.env.GOOGLE_OAUTH_REDIRECT_URL || DEFAULT_REDIRECT_URL,
      scope: process.env.GOOGLE_OAUTH_SCOPE || DEFAULT_SCOPE,
    };
  }

  get redirectUrl() {
    return this.oauthConfig.redirectUrl;
  }

  async clientCredentials() {
    const client = await getGoogleOAuthClient();
    if (!client) {
      throw new AppError('VALIDATION', 'No Google OAuth client is stored. Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in backend/.env and restart once to import them (see docs/mcp-integrations/auth-setup.md).');
    }
    return client;
  }

  /** @param {{ returnTo?: 'admin'|'chat' }} [opts] */
  async createAuthorizationUrl({ returnTo = 'admin' } = {}) {
    const { clientId } = await this.clientCredentials();
    const codeVerifier = generateCodeVerifier();
    const { url } = await issueOAuthState(PROVIDER, (state) => {
      const authUrl = new URL(AUTHORIZE_URL);
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', this.redirectUrl);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', this.oauthConfig.scope);
      authUrl.searchParams.set('state', state);
      // Offline access returns a refresh token; consent makes Google return it on reconnect too.
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('include_granted_scopes', 'true');
      authUrl.searchParams.set('code_challenge', generateCodeChallenge(codeVerifier));
      authUrl.searchParams.set('code_challenge_method', 'S256');
      return authUrl.toString();
    }, { codeVerifier, returnTo });
    return url;
  }

  async requestToken(params) {
    const { clientId, clientSecret } = await this.clientCredentials();
    const res = await axios.post(TOKEN_URL, new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      ...params,
    }).toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      timeout: 8000,
    });
    if (!res.data?.access_token) throw new Error('Google OAuth token request returned invalid payload');
    return res.data;
  }

  async exchangeCodeForTokens(code, codeVerifier) {
    const tokens = await this.requestToken({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUrl,
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
    });
    // id_token is not needed and is not stored.
    const { id_token: _idToken, ...rest } = tokens;
    await oauthStore.saveTokens(PROVIDER, withExpiry(rest));
    return rest;
  }

  /** Google keeps the same refresh token; oauthShared keeps the stored one. */
  async requestRefresh(refreshToken) {
    const { id_token: _idToken, ...rest } = await this.requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken });
    return rest;
  }

  async resolveTokens() {
    return resolveOAuthTokens(PROVIDER, this);
  }

  /** Revoke the grant at Google (refresh token revokes the whole grant). Failures are logged. */
  async revoke() {
    const tokens = await oauthStore.getTokens(PROVIDER);
    const token = tokens?.refresh_token || tokens?.access_token;
    if (!token) return false;
    try {
      await axios.post(REVOKE_URL, new URLSearchParams({ token }).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 8000,
      });
      return true;
    } catch (err) {
      recordHandledError('mcp.googleOAuth.revoke', new Error(describeOAuthError(err)));
      return false;
    }
  }

  async invalidateCredentials() {
    await oauthStore.clear(PROVIDER);
  }
}

/**
 * OAuth access for GoogleCalendarClient.
 * @returns {Promise<{ status: 'connected'|'expired'|'disconnected', accessToken: string|null }>}
 */
export async function getGoogleOAuthAccess() {
  const { status, tokens } = await new GoogleOAuthProvider().resolveTokens();
  return { status, accessToken: status === 'connected' ? tokens.access_token : null };
}
