/**
 * OAuth credential storage for Jira / GitHub / Notion (integration_credentials, oauth_pending_states).
 *
 * - Tokens and PKCE verifiers are encrypted with oauthCrypto before they reach the database.
 * - Token objects keep the OAuth response shape: { access_token, refresh_token, token_type, scope,
 *   expires_at (epoch ms), ...non-secret provider fields such as workspace_name }.
 * - withRefreshLock() holds a row lock (SELECT ... FOR UPDATE) so the API and the worker never
 *   refresh the same rotating refresh token at once.
 * - Each connection is read and decrypted once per process, then shared read-only by every request.
 *   It is read again after a save, refresh or disconnect, in this process or another one
 *   (forgetConnections, called by settingsService when PostgreSQL reports a change).
 * - Rows written before migration 005 (user_preferences `mcp.<provider>.oauth.*`) are moved here,
 *   encrypted, the first time a provider is read.
 *
 * Tokens are never logged.
 */
import crypto from 'crypto';
import db from '../db/index.js';
import { encryptSecret, decryptSecret } from './oauthCrypto.js';
import { recordHandledError } from '../core/safe.js';
import { info } from '../utils/logger.js';

const SECRET_FIELDS = new Set(['access_token', 'refresh_token']);
const COLUMN_FIELDS = new Set(['token_type', 'scope', 'expires_at', 'expires_in']);

const legacyChecked = new Set();

/** provider → Promise<{ row, tokens }> */
const connections = new Map();

/** Read this provider (or all of them) from the database again on next use. */
export function forgetConnections(provider = null) {
  if (provider) connections.delete(provider);
  else connections.clear();
}

export function hashState(state) {
  return crypto.createHash('sha256').update(String(state || '')).digest('hex');
}

/** Non-secret provider fields of a token response (workspace_name, bot_id, ...). */
function accountFields(tokens = {}) {
  return Object.fromEntries(Object.entries(tokens).filter(([k]) => !SECRET_FIELDS.has(k) && !COLUMN_FIELDS.has(k)));
}

/** Row → token object. Throws when a token cannot be decrypted. */
function tokensFromRow(row) {
  if (!row?.access_token_enc) return null;
  const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : null;
  return {
    ...(row.account || {}),
    access_token: decryptSecret(row.access_token_enc),
    ...(row.refresh_token_enc ? { refresh_token: decryptSecret(row.refresh_token_enc) } : {}),
    ...(row.token_type ? { token_type: row.token_type } : {}),
    ...(row.scope ? { scope: row.scope } : {}),
    ...(Number.isFinite(expiresAt) ? { expires_at: expiresAt } : {}),
  };
}

function rowFields(tokens, { existing = null, keepExisting = false, resources, status, lastError, refreshed = false } = {}) {
  const expiresAt = Number(tokens.expires_at);
  return {
    accessTokenEnc: encryptSecret(tokens.access_token),
    refreshTokenEnc: encryptSecret(tokens.refresh_token),
    tokenType: tokens.token_type || null,
    scope: tokens.scope || null,
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? new Date(expiresAt) : null,
    account: keepExisting ? { ...(existing?.account || {}), ...accountFields(tokens) } : accountFields(tokens),
    resources: resources !== undefined ? resources : (keepExisting ? existing?.resources || [] : []),
    status: status || 'connected',
    lastError: lastError ?? null,
    refreshed,
  };
}

/** Move pre-005 user_preferences rows for `provider` into integration_credentials (once per process). */
async function importLegacy(provider) {
  if (legacyChecked.has(provider)) return;
  try {
    await db.withTransaction(async (client) => {
      const legacy = await db.takeLegacyOAuthPreferences(provider, { client });
      if (!legacy.tokens?.access_token) return;
      const existing = await db.getIntegrationCredential(provider, { client, forUpdate: true });
      if (existing) return;
      const resources = Array.isArray(legacy.accessibleResources) ? legacy.accessibleResources : [];
      await db.saveIntegrationCredential(provider, rowFields(legacy.tokens, { resources }), { client });
      info({ module: 'oauthStore', action: 'importLegacy', provider }, `Moved stored ${provider} OAuth tokens to integration_credentials`);
    });
    legacyChecked.add(provider);
  } catch (err) {
    recordHandledError(`mcp.oauthStore.importLegacy.${provider}`, err);
  }
}

async function readRow(provider) {
  await importLegacy(provider);
  return db.getIntegrationCredential(provider);
}

/** Decrypt, or mark the row unusable and return no tokens when the key changed. */
async function decodeOrFlag(provider, row) {
  try {
    return { row, tokens: tokensFromRow(row) };
  } catch (err) {
    recordHandledError(`mcp.oauthStore.decrypt.${provider}`, err);
    if (row.last_error === 'decrypt_failed') return { row, tokens: null };
    const flagged = await db.updateIntegrationCredentialMeta(provider, { status: 'error', lastError: 'decrypt_failed' })
      .catch((e) => recordHandledError(`mcp.oauthStore.flagDecrypt.${provider}`, e));
    return { row: flagged || row, tokens: null };
  }
}

function connection(provider) {
  const known = connections.get(provider);
  if (known) return known;
  const loading = readRow(provider).then(async (stored) => {
    if (!stored) return { row: null, tokens: null };
    const { row, tokens } = await decodeOrFlag(provider, stored);
    return { row: Object.freeze({ ...row }), tokens: Object.freeze(tokens) };
  });
  connections.set(provider, loading);
  return loading.catch((err) => {
    if (connections.get(provider) === loading) connections.delete(provider);
    throw err;
  });
}

export const oauthStore = {
  async getTokens(provider) {
    return (await connection(provider)).tokens;
  },

  /**
   * Save a fresh token set (code exchange). Replaces resources and account unless `keepExisting`.
   * @returns {Promise<object>} the stored token object
   */
  async saveTokens(provider, tokens, opts = {}) {
    const existing = opts.keepExisting ? await db.getIntegrationCredential(provider) : null;
    const row = await db.saveIntegrationCredential(provider, rowFields(tokens, { ...opts, existing }));
    forgetConnections(provider);
    return tokensFromRow(row);
  },

  /** Non-secret connection details for status endpoints, or null when never connected. */
  async getRecord(provider) {
    const { row } = await connection(provider);
    if (!row) return null;
    return {
      status: row.status,
      lastError: row.last_error || null,
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      scope: row.scope || null,
      account: row.account || {},
      resources: Array.isArray(row.resources) ? row.resources : [],
      hasRefreshToken: !!row.refresh_token_enc,
      connectedAt: row.connected_at ? new Date(row.connected_at).toISOString() : null,
      lastRefreshedAt: row.last_refreshed_at ? new Date(row.last_refreshed_at).toISOString() : null,
    };
  },

  async getResources(provider) {
    const { row } = await connection(provider);
    return Array.isArray(row?.resources) ? row.resources : [];
  },

  /** Update resources / status / lastError on an existing row (no-op when not connected). */
  async updateMeta(provider, fields) {
    const row = await db.updateIntegrationCredentialMeta(provider, fields);
    forgetConnections(provider);
    return row;
  },

  async clear(provider) {
    await db.deleteIntegrationCredential(provider);
    forgetConnections(provider);
    await db.deleteOAuthPendingState(provider);
  },

  async setPending(provider, { state, url, codeVerifier = null, returnTo = null }) {
    await db.setOAuthPendingState(provider, {
      stateHash: hashState(state),
      codeVerifierEnc: encryptSecret(codeVerifier),
      authorizationUrl: url,
      returnTo,
    });
  },

  /** @returns {Promise<{ url: string, createdAt: number, stateHash: string, returnTo: string|null } | null>} */
  async getPending(provider) {
    const row = await db.getOAuthPendingState(provider);
    return row ? { url: row.authorization_url, createdAt: new Date(row.created_at).getTime(), stateHash: row.state_hash, returnTo: row.return_to || null } : null;
  },

  /** Remove and return the pending request (single use), with the decrypted PKCE verifier. */
  async takePending(provider) {
    const row = await db.takeOAuthPendingState(provider);
    if (!row) return null;
    return {
      url: row.authorization_url,
      createdAt: new Date(row.created_at).getTime(),
      stateHash: row.state_hash,
      returnTo: row.return_to || null,
      codeVerifier: decryptSecret(row.code_verifier_enc),
    };
  },

  async clearPending(provider) {
    await db.deleteOAuthPendingState(provider);
  },

  /**
   * Run `fn` while holding the provider's credential row lock.
   * @template T
   * @param {string} provider
   * @param {(locked: { getTokens: () => object|null, saveTokens: (tokens: object) => Promise<object> }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withRefreshLock(provider, fn) {
    return db.withTransaction(async (client) => {
      const row = await db.getIntegrationCredential(provider, { client, forUpdate: true });
      return fn({
        getTokens: () => tokensFromRow(row),
        saveTokens: async (tokens) => {
          const saved = await db.saveIntegrationCredential(
            provider,
            rowFields(tokens, { existing: row, keepExisting: true, refreshed: true }),
            { client },
          );
          return tokensFromRow(saved);
        },
      });
    }).finally(() => forgetConnections(provider));
  },
};

/** Test hook: forget which providers were already checked for pre-005 rows. */
export function resetOAuthStoreForTests() {
  legacyChecked.clear();
  forgetConnections();
}

export default oauthStore;
