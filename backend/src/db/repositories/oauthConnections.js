/**
 * integration_credentials and oauth_pending_states (migration 005).
 * Methods are mixed into DatabaseService (src/db/postgres.js); `this` is the service.
 *
 * Token columns are ciphertext: encryption and decryption happen in src/mcp/oauthStore.js.
 * Methods that take `{ client }` run on that transaction client (see withTransaction).
 */
import { safeJsonParse } from '../rowMappers.js';
import { notifyCredentialChange } from './connectionChanges.js';

const CREDENTIAL_COLUMNS = `provider, auth_type, access_token_enc, refresh_token_enc, token_type, scope, expires_at,
  account, resources, status, last_error, connected_at, last_refreshed_at, updated_at`;

const PENDING_COLUMNS = 'provider, state_hash, code_verifier_enc, authorization_url, return_to, created_at';

/** Columns updateIntegrationCredentialMeta may change, keyed by the field name callers pass. */
const META_FIELDS = {
  resources: { column: 'resources', json: true },
  account: { column: 'account', json: true },
  status: { column: 'status' },
  lastError: { column: 'last_error' },
};

export class OAuthConnectionsRepository {
  async getIntegrationCredential(provider, { client = null, forUpdate = false } = {}) {
    if (!client) await this.ensureInitialized();
    const res = await (client || this.pool).query(
      `SELECT ${CREDENTIAL_COLUMNS} FROM integration_credentials WHERE provider = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [provider],
    );
    return res.rows[0] || null;
  }

  /**
   * Insert or replace the token set for a provider. `connected_at` is kept on replace.
   * @param {string} provider
   * @param {{ authType?: string, accessTokenEnc: string, refreshTokenEnc?: string|null, tokenType?: string|null,
   *   scope?: string|null, expiresAt?: Date|null, account?: object, resources?: any[], status?: string,
   *   lastError?: string|null, refreshed?: boolean }} fields
   */
  async saveIntegrationCredential(provider, fields, { client = null } = {}) {
    if (!client) await this.ensureInitialized();
    const res = await (client || this.pool).query(
      `
        INSERT INTO integration_credentials
          (provider, auth_type, access_token_enc, refresh_token_enc, token_type, scope, expires_at,
           account, resources, status, last_error, last_refreshed_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, CASE WHEN $12 THEN NOW() ELSE NULL END, NOW())
        ON CONFLICT (provider) DO UPDATE SET
          auth_type = EXCLUDED.auth_type,
          access_token_enc = EXCLUDED.access_token_enc,
          refresh_token_enc = EXCLUDED.refresh_token_enc,
          token_type = EXCLUDED.token_type,
          scope = EXCLUDED.scope,
          expires_at = EXCLUDED.expires_at,
          account = EXCLUDED.account,
          resources = EXCLUDED.resources,
          status = EXCLUDED.status,
          last_error = EXCLUDED.last_error,
          last_refreshed_at = COALESCE(EXCLUDED.last_refreshed_at, integration_credentials.last_refreshed_at),
          updated_at = NOW()
        RETURNING ${CREDENTIAL_COLUMNS}
      `,
      [
        provider,
        fields.authType || 'oauth',
        fields.accessTokenEnc,
        fields.refreshTokenEnc ?? null,
        fields.tokenType ?? null,
        fields.scope ?? null,
        fields.expiresAt ?? null,
        JSON.stringify(fields.account || {}),
        JSON.stringify(Array.isArray(fields.resources) ? fields.resources : []),
        fields.status || 'connected',
        fields.lastError ?? null,
        !!fields.refreshed,
      ],
    );
    await notifyCredentialChange(client || this.pool, provider);
    return res.rows[0];
  }

  /**
   * Change non-secret fields (resources, account, status, lastError) of an existing row.
   * @returns {Promise<object|null>} the updated row, or null when the provider has no row
   */
  async updateIntegrationCredentialMeta(provider, fields, { client = null } = {}) {
    const sets = [];
    const params = [provider];
    for (const [field, spec] of Object.entries(META_FIELDS)) {
      if (fields[field] === undefined) continue;
      params.push(spec.json ? JSON.stringify(fields[field]) : fields[field]);
      sets.push(`${spec.column} = $${params.length}${spec.json ? '::jsonb' : ''}`);
    }
    if (sets.length === 0) return this.getIntegrationCredential(provider, { client });
    if (!client) await this.ensureInitialized();
    const res = await (client || this.pool).query(
      `UPDATE integration_credentials SET ${sets.join(', ')}, updated_at = NOW() WHERE provider = $1 RETURNING ${CREDENTIAL_COLUMNS}`,
      params,
    );
    await notifyCredentialChange(client || this.pool, provider);
    return res.rows[0] || null;
  }

  async deleteIntegrationCredential(provider) {
    await this.ensureInitialized();
    await this.pool.query('DELETE FROM integration_credentials WHERE provider = $1', [provider]);
    await notifyCredentialChange(this.pool, provider);
  }

  /** Replace the pending authorization request for a provider. */
  async setOAuthPendingState(provider, { stateHash, codeVerifierEnc = null, authorizationUrl, returnTo = null }) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `
        INSERT INTO oauth_pending_states (provider, state_hash, code_verifier_enc, authorization_url, return_to, created_at)
        VALUES ($1, $2, $3, $4, $5, NOW())
        ON CONFLICT (provider) DO UPDATE SET
          state_hash = EXCLUDED.state_hash,
          code_verifier_enc = EXCLUDED.code_verifier_enc,
          authorization_url = EXCLUDED.authorization_url,
          return_to = EXCLUDED.return_to,
          created_at = NOW()
        RETURNING ${PENDING_COLUMNS}
      `,
      [provider, stateHash, codeVerifierEnc, authorizationUrl, returnTo],
    );
    return res.rows[0];
  }

  async getOAuthPendingState(provider) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `SELECT ${PENDING_COLUMNS} FROM oauth_pending_states WHERE provider = $1`,
      [provider],
    );
    return res.rows[0] || null;
  }

  /** Remove and return the pending request in one statement, so a `state` can be used only once. */
  async takeOAuthPendingState(provider) {
    await this.ensureInitialized();
    const res = await this.pool.query(
      `DELETE FROM oauth_pending_states WHERE provider = $1 RETURNING ${PENDING_COLUMNS}`,
      [provider],
    );
    return res.rows[0] || null;
  }

  async deleteOAuthPendingState(provider) {
    await this.ensureInitialized();
    await this.pool.query('DELETE FROM oauth_pending_states WHERE provider = $1', [provider]);
  }

  /**
   * Remove and return the pre-005 `mcp.<provider>.oauth.*` rows from user_preferences
   * (tokens, accessibleResources, pendingState, clientInfo). Values are parsed JSON.
   * @returns {Promise<Record<string, any>>} keyed by the last key segment, e.g. { tokens, accessibleResources }
   */
  async takeLegacyOAuthPreferences(provider, { client }) {
    const prefix = `mcp.${provider}.oauth.`;
    const res = await client.query(
      `DELETE FROM user_preferences WHERE key LIKE $1 RETURNING key, value`,
      [`${prefix.replace(/[\\%_]/g, '\\$&')}%`],
    );
    const out = {};
    for (const row of res.rows) {
      out[row.key.slice(prefix.length)] = safeJsonParse(row.value);
    }
    return out;
  }
}
