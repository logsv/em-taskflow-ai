/**
 * Shared pieces of the Jira / GitHub / Notion OAuth flows:
 * - single-use `state` (CSRF guard) with a 10 minute lifetime, stored with the PKCE verifier
 * - token expiry bookkeeping and refresh-on-read
 *
 * Tokens are never logged. Errors are logged by HTTP status / OAuth error code only.
 */
import crypto from 'crypto';
import legacyPreferenceRepository from '../persistence/legacy/LegacyPreferenceRepository.js';
import { recordHandledError } from '../core/safe.js';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

export class OAuthStateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OAuthStateError';
    this.code = 'OAUTH_STATE_INVALID';
  }
}

function pendingKey(provider) {
  return `mcp.${provider}.oauth.pendingState`;
}

export function generateCodeVerifier() {
  return crypto.randomBytes(32).toString('base64url');
}

export function generateCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

/**
 * Creates and stores a fresh `state` for `provider`, replacing any earlier pending request.
 * @param {string} provider
 * @param {(state: string) => string} buildUrl builds the authorization URL for this state
 * @param {Record<string, any>} [extra] stored alongside (e.g. codeVerifier)
 */
export async function issueOAuthState(provider, buildUrl, extra = {}) {
  const state = crypto.randomBytes(16).toString('hex');
  const url = buildUrl(state);
  await legacyPreferenceRepository.set(pendingKey(provider), {
    ...extra,
    state,
    url,
    createdAt: new Date().toISOString(),
  });
  return { state, url };
}

function isPendingFresh(pending, now) {
  const createdAt = Date.parse(pending?.createdAt || '');
  return Number.isFinite(createdAt) && now - createdAt <= OAUTH_STATE_TTL_MS;
}

/** The pending (not yet expired) authorization request, or null. */
export async function getPendingOAuthState(provider, now = Date.now()) {
  const pending = await legacyPreferenceRepository.get(pendingKey(provider));
  return pending?.state && isPendingFresh(pending, now) ? pending : null;
}

/**
 * Validates `state` from the callback and consumes the pending request (single use).
 * @returns {Promise<Record<string, any>>} the stored pending request (incl. codeVerifier)
 * @throws {OAuthStateError}
 */
export async function consumeOAuthState(provider, state, now = Date.now()) {
  const key = pendingKey(provider);
  const pending = await legacyPreferenceRepository.get(key);
  await legacyPreferenceRepository.set(key, null);

  if (!pending?.state) {
    throw new OAuthStateError(`No pending ${provider} OAuth request. Start the connection again from Admin Settings.`);
  }
  const expected = Buffer.from(String(pending.state));
  const received = Buffer.from(String(state || ''));
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw new OAuthStateError(`${provider} OAuth state did not match. Start the connection again from Admin Settings.`);
  }
  if (!isPendingFresh(pending, now)) {
    throw new OAuthStateError(`${provider} OAuth request expired. Start the connection again from Admin Settings.`);
  }
  return pending;
}

export async function clearPendingOAuthState(provider) {
  await legacyPreferenceRepository.set(pendingKey(provider), null);
}

/** Adds `expires_at` (epoch ms) when the token response has `expires_in`. */
export function withExpiry(tokens, now = Date.now()) {
  const expiresIn = Number(tokens?.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    return { ...tokens, expires_at: now + expiresIn * 1000 };
  }
  return { ...tokens };
}

export function isTokenExpired(tokens, now = Date.now()) {
  return !!tokens?.expires_at && now >= Number(tokens.expires_at) - REFRESH_SKEW_MS;
}

const inflightRefresh = new Map();

/**
 * Returns usable tokens for a provider, refreshing them when expired.
 * @param {string} name provider name (jira | github | notion)
 * @param {{ tokens: () => Promise<any>, refreshTokens: (refreshToken: string) => Promise<any> }} provider
 * @returns {Promise<{ status: 'connected'|'expired'|'disconnected', tokens: any }>}
 */
export async function resolveOAuthTokens(name, provider, now = Date.now()) {
  const tokens = await provider.tokens();
  if (!tokens?.access_token) return { status: 'disconnected', tokens: null };
  if (!isTokenExpired(tokens, now)) return { status: 'connected', tokens };
  if (!tokens.refresh_token) return { status: 'expired', tokens: null };

  // Refresh tokens may rotate: never run two refreshes for the same provider at once.
  if (!inflightRefresh.has(name)) {
    inflightRefresh.set(name, provider.refreshTokens(tokens.refresh_token).finally(() => inflightRefresh.delete(name)));
  }
  try {
    const refreshed = await inflightRefresh.get(name);
    return { status: 'connected', tokens: refreshed };
  } catch (err) {
    recordHandledError(`mcp.${name}OAuth.refresh`, new Error(describeOAuthError(err)));
    return { status: 'expired', tokens: null };
  }
}

/** A log-safe description of a token endpoint failure (status + OAuth error code, no secrets). */
export function describeOAuthError(err) {
  const status = err?.response?.status;
  const code = err?.response?.data?.error;
  if (status || code) {
    return `OAuth token request failed${status ? ` (HTTP ${status})` : ''}${code ? `: ${typeof code === 'string' ? code : 'error'}` : ''}`;
  }
  return err?.message || String(err);
}
