/**
 * In-memory stand-in for the integration_credentials / oauth_pending_states repository methods
 * (src/db/repositories/oauthConnections.js), so OAuth specs exercise oauthStore and encryption
 * without PostgreSQL. Rows use the same snake_case columns as the SQL.
 */
import databaseService from '../../src/db/postgres.js';
import { config } from '../../src/config.js';
import { decryptSecret, encryptSecret } from '../../src/mcp/oauthCrypto.js';
import { resetOAuthStoreForTests, forgetConnections } from '../../src/mcp/oauthStore.js';
import { installFakeRemoteMcpServer } from './remoteMcpServer.js';

export const TEST_OAUTH_ENC_KEY = 'test-credentials-key-0123456789abcdef';

export function stubOAuthStoreDb(sandbox, { encryptionKey = TEST_OAUTH_ENC_KEY } = {}) {
  sandbox.stub(config.credentials, 'encryptionKey').value(encryptionKey);
  // OAuth specs never reach real remote MCP servers (no client registrations at Atlassian / Notion).
  installFakeRemoteMcpServer();
  const credentials = new Map();
  const pending = new Map();
  const legacy = new Map();
  const now = () => new Date();

  sandbox.stub(databaseService, 'withTransaction').callsFake(async (fn) => fn({ fake: true }));
  sandbox.stub(databaseService, 'getIntegrationCredential').callsFake(async (provider) => credentials.get(provider) || null);
  sandbox.stub(databaseService, 'saveIntegrationCredential').callsFake(async (provider, f) => {
    const existing = credentials.get(provider);
    const row = {
      provider,
      auth_type: f.authType || 'oauth',
      access_token_enc: f.accessTokenEnc,
      refresh_token_enc: f.refreshTokenEnc ?? null,
      token_type: f.tokenType ?? null,
      scope: f.scope ?? null,
      expires_at: f.expiresAt ?? null,
      account: f.account || {},
      resources: Array.isArray(f.resources) ? f.resources : [],
      status: f.status || 'connected',
      last_error: f.lastError ?? null,
      connected_at: existing?.connected_at || now(),
      last_refreshed_at: f.refreshed ? now() : existing?.last_refreshed_at || null,
      updated_at: now(),
    };
    credentials.set(provider, row);
    return row;
  });
  sandbox.stub(databaseService, 'updateIntegrationCredentialMeta').callsFake(async (provider, f) => {
    const row = credentials.get(provider);
    if (!row) return null;
    if (f.resources !== undefined) row.resources = f.resources;
    if (f.account !== undefined) row.account = f.account;
    if (f.status !== undefined) row.status = f.status;
    if (f.lastError !== undefined) row.last_error = f.lastError;
    row.updated_at = now();
    return row;
  });
  sandbox.stub(databaseService, 'deleteIntegrationCredential').callsFake(async (provider) => { credentials.delete(provider); });
  sandbox.stub(databaseService, 'setOAuthPendingState').callsFake(async (provider, f) => {
    const row = { provider, state_hash: f.stateHash, code_verifier_enc: f.codeVerifierEnc ?? null, authorization_url: f.authorizationUrl, return_to: f.returnTo ?? null, created_at: now() };
    pending.set(provider, row);
    return row;
  });
  sandbox.stub(databaseService, 'getOAuthPendingState').callsFake(async (provider) => pending.get(provider) || null);
  sandbox.stub(databaseService, 'takeOAuthPendingState').callsFake(async (provider) => {
    const row = pending.get(provider) || null;
    pending.delete(provider);
    return row;
  });
  sandbox.stub(databaseService, 'deleteOAuthPendingState').callsFake(async (provider) => { pending.delete(provider); });
  sandbox.stub(databaseService, 'takeLegacyOAuthPreferences').callsFake(async (provider) => {
    const out = {};
    for (const [key, value] of [...legacy.entries()]) {
      const prefix = `mcp.${provider}.oauth.`;
      if (key.startsWith(prefix)) {
        out[key.slice(prefix.length)] = value;
        legacy.delete(key);
      }
    }
    return out;
  });

  resetOAuthStoreForTests();

  return {
    credentials,
    pending,
    legacy,
    /** Decrypted token object as oauthStore would return it, or null. */
    tokens(provider) {
      const row = credentials.get(provider);
      if (!row) return null;
      return {
        ...(row.account || {}),
        access_token: decryptSecret(row.access_token_enc),
        ...(row.refresh_token_enc ? { refresh_token: decryptSecret(row.refresh_token_enc) } : {}),
        ...(row.expires_at ? { expires_at: new Date(row.expires_at).getTime() } : {}),
      };
    },
    /** Store a connected token set directly (as a previous connect would have). */
    seed(provider, tokens, { resources = [], status = 'connected' } = {}) {
      const { access_token: at, refresh_token: rt, expires_at: exp, ...account } = tokens;
      credentials.set(provider, {
        provider,
        auth_type: 'oauth',
        access_token_enc: encryptSecret(at),
        refresh_token_enc: encryptSecret(rt),
        token_type: null,
        scope: null,
        expires_at: exp ? new Date(exp) : null,
        account,
        resources,
        status,
        last_error: null,
        connected_at: now(),
        last_refreshed_at: null,
        updated_at: now(),
      });
      forgetConnections(provider);
    },
    /** Backdate the pending request for `provider` by `ms`. */
    agePending(provider, ms) {
      const row = pending.get(provider);
      if (row) row.created_at = new Date(row.created_at.getTime() - ms);
    },
  };
}
