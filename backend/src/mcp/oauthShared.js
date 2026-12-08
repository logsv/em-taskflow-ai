/**
 * Shared pieces of the Jira / GitHub / Notion OAuth flows:
 * - single-use `state` (CSRF guard) with a 10 minute lifetime, stored hashed with the PKCE verifier
 * - token expiry bookkeeping and refresh-on-read, serialised across processes by a row lock
 *
 * Storage lives in oauthStore.js (encrypted, integration_credentials table).
 * Tokens are never logged. Errors are logged by HTTP status / OAuth error code only.
 */
import crypto from 'crypto';
import oauthStore, { hashState } from './oauthStore.js';
import { recordHandledError } from '../core/safe.js';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

/** Where an authorization request was started; the callback returns there. */
export const OAUTH_RETURN_TARGETS = ['admin', 'chat'];

export function normalizeReturnTo(value) {
  return OAUTH_RETURN_TARGETS.includes(value) ? value : 'admin';
}

export class OAuthStateError extends Error {
  constructor(message, { returnTo = null } = {}) {
    super(message);
    this.name = 'OAuthStateError';
    this.code = 'OAUTH_STATE_INVALID';
    this.returnTo = returnTo;
  }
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
 * @param {{ codeVerifier?: string, returnTo?: 'admin'|'chat' }} [extra] stored alongside (verifier encrypted)
 */
export async function issueOAuthState(provider, buildUrl, extra = {}) {
  const state = crypto.randomBytes(16).toString('hex');
  const url = buildUrl(state);
  await oauthStore.setPending(provider, { state, url, codeVerifier: extra.codeVerifier || null, returnTo: normalizeReturnTo(extra.returnTo) });
  return { state, url };
}

function isPendingFresh(pending, now) {
  return Number.isFinite(pending?.createdAt) && now - pending.createdAt <= OAUTH_STATE_TTL_MS;
}

/** The pending (not yet expired) authorization request ({ url, createdAt }), or null. */
export async function getPendingOAuthState(provider, now = Date.now()) {
  const pending = await oauthStore.getPending(provider);
  return pending && isPendingFresh(pending, now) ? pending : null;
}

/**
 * Validates `state` from the callback and consumes the pending request (single use).
 * @returns {Promise<{ url: string, createdAt: number, codeVerifier: string|null, returnTo: 'admin'|'chat' }>}
 * @throws {OAuthStateError} carries `returnTo` of the consumed request, when there was one
 */
export async function consumeOAuthState(provider, state, now = Date.now()) {
  const pending = await oauthStore.takePending(provider);
  if (!pending?.stateHash) {
    throw new OAuthStateError(`No pending ${provider} OAuth request. Start the connection again.`);
  }
  const returnTo = normalizeReturnTo(pending.returnTo);
  const expected = Buffer.from(pending.stateHash, 'hex');
  const received = Buffer.from(hashState(state), 'hex');
  if (!state || expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw new OAuthStateError(`${provider} OAuth state did not match. Start the connection again.`, { returnTo });
  }
  if (!isPendingFresh(pending, now)) {
    throw new OAuthStateError(`${provider} OAuth request expired. Start the connection again.`, { returnTo });
  }
  return { url: pending.url, createdAt: pending.createdAt, codeVerifier: pending.codeVerifier, returnTo };
}

/** Run the code exchange for a consumed request; errors carry its `returnTo` for the callback redirect. */
export async function exchangeForPending(pending, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err && typeof err === 'object') err.returnTo = pending?.returnTo || 'admin';
    throw err;
  }
}

export async function clearPendingOAuthState(provider) {
  await oauthStore.clearPending(provider);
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
 * Refresh under the provider's row lock. Another process may have refreshed while we waited for
 * the lock: re-read the row and only call the token endpoint when it is still expired.
 */
async function refreshUnderLock(name, provider) {
  return oauthStore.withRefreshLock(name, async (locked) => {
    const current = locked.getTokens();
    if (!current?.access_token) return { status: 'disconnected', tokens: null };
    if (!isTokenExpired(current)) return { status: 'connected', tokens: current };
    if (!current.refresh_token) return { status: 'expired', tokens: null };
    const fresh = await provider.requestRefresh(current.refresh_token);
    // Providers that rotate refresh tokens return the new one; others keep the old one.
    const saved = await locked.saveTokens(withExpiry({ refresh_token: current.refresh_token, ...fresh }));
    return { status: 'connected', tokens: saved };
  });
}

/**
 * Returns usable tokens for a provider, refreshing them when expired.
 * @param {string} name provider name (jira | github | notion)
 * @param {{ requestRefresh: (refreshToken: string) => Promise<object> }} provider calls the token
 *   endpoint and returns the raw token response (it does not store anything)
 * @returns {Promise<{ status: 'connected'|'expired'|'disconnected', tokens: any }>}
 */
export async function resolveOAuthTokens(name, provider, now = Date.now()) {
  const tokens = await oauthStore.getTokens(name);
  if (!tokens?.access_token) return { status: 'disconnected', tokens: null };
  if (!isTokenExpired(tokens, now)) return { status: 'connected', tokens };
  if (!tokens.refresh_token) return { status: 'expired', tokens: null };

  // One refresh per provider per process; the row lock covers other processes.
  if (!inflightRefresh.has(name)) {
    inflightRefresh.set(name, refreshUnderLock(name, provider).finally(() => inflightRefresh.delete(name)));
  }
  try {
    return await inflightRefresh.get(name);
  } catch (err) {
    const reason = describeOAuthError(err);
    recordHandledError(`mcp.${name}OAuth.refresh`, new Error(reason));
    await oauthStore.updateMeta(name, { status: 'expired', lastError: reason.slice(0, 200) })
      .catch((e) => recordHandledError(`mcp.${name}OAuth.refreshStatus`, e));
    return { status: 'expired', tokens: null };
  }
}

/**
 * Non-secret connection details for a provider's status endpoint, or null when never connected.
 * @returns {Promise<{ status, lastError, expiresAt, scope, hasRefreshToken, connectedAt, lastRefreshedAt } | null>}
 */
export async function getOAuthConnectionDetails(name) {
  const record = await oauthStore.getRecord(name);
  if (!record) return null;
  const { account: _account, resources: _resources, ...details } = record;
  return details;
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
