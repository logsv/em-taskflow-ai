/**
 * OAuth connection storage against a real PostgreSQL (migration 005, oauthStore).
 * Runs when TEST_DATABASE_URL is set (CI sets it). Uses its own <db>_oauth_it database and starts
 * from an empty schema. Skipped, not passed, when no database is configured.
 */
import pg from 'pg';
import sinon from 'sinon';
import db from '../../src/db/postgres.js';
import { config, getDatabaseConfig } from '../../src/config.js';
import { listenForCredentialChanges, notifyCredentialChange } from '../../src/db/repositories/connectionChanges.js';
import { runMigrations } from '../../src/db/migrator.js';
import { oauthStore, resetOAuthStoreForTests } from '../../src/mcp/oauthStore.js';
import { isTokenExpired } from '../../src/mcp/oauthShared.js';

const baseUrl = process.env.TEST_DATABASE_URL;

async function ensureIsolatedDatabase() {
  const parsed = new URL(baseUrl);
  const name = `${parsed.pathname.replace(/^\//, '') || 'taskflow'}_oauth_it`.replace(/[^a-zA-Z0-9_]/g, '_');
  const admin = new pg.Client({ connectionString: baseUrl });
  await admin.connect();
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

describe('OAuth connection storage (integration)', () => {
  let pool;
  let saved;

  beforeAll(async () => {
    if (!baseUrl) return;
    pool = new pg.Pool({ connectionString: await ensureIsolatedDatabase(), max: 4 });
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await runMigrations(pool);
  });

  afterAll(async () => {
    if (pool) await pool.end();
    db.pool = null;
    db.initialized = false;
  });

  beforeEach(async function () {
    if (!baseUrl) {
      pending('TEST_DATABASE_URL not set');
      return;
    }
    saved = { pool: db.pool, initialized: db.initialized };
    db.pool = pool;
    db.initialized = true;
    db.initializing = null;
    sinon.stub(config.credentials, 'encryptionKey').value('integration-test-key-0123456789abcdef');
    resetOAuthStoreForTests();
    await pool.query('DELETE FROM integration_credentials');
    await pool.query('DELETE FROM oauth_pending_states');
    await pool.query("DELETE FROM user_preferences WHERE key LIKE 'mcp.%.oauth.%'");
  });

  afterEach(() => {
    sinon.restore();
    if (saved) {
      db.pool = saved.pool;
      db.initialized = saved.initialized;
    }
  });

  it('reports changes made by another process, and only those', async () => {
    const other = new pg.Client({ connectionString: getDatabaseConfig().url });
    await other.connect();
    const changes = [];
    let stop;
    try {
      await new Promise((resolve) => { stop = listenForCredentialChanges({ onChange: (key) => changes.push(key), onConnect: resolve }); });
      await notifyCredentialChange(other, 'own-change');
      await notifyCredentialChange(other, 'github', 'another-process');
      const deadline = Date.now() + 3000;
      while (changes.length === 0 && Date.now() < deadline) await new Promise((r) => { setTimeout(r, 20); });
      expect(changes).toEqual(['github']);
    } finally {
      await stop();
      await other.end();
    }
  });

  it('stores tokens encrypted and reads them back', async () => {
    await oauthStore.saveTokens('github', { access_token: 'gho_plain_value', refresh_token: 'ghr_plain', scope: 'repo', expires_at: Date.now() + 3600_000 });
    const raw = await pool.query("SELECT * FROM integration_credentials WHERE provider = 'github'");
    expect(JSON.stringify(raw.rows[0])).not.toContain('gho_plain_value');
    expect(JSON.stringify(raw.rows[0])).not.toContain('ghr_plain');
    const tokens = await oauthStore.getTokens('github');
    expect(tokens).toEqual(jasmine.objectContaining({ access_token: 'gho_plain_value', refresh_token: 'ghr_plain', scope: 'repo' }));
  });

  it('uses a pending state once and remembers where it was started', async () => {
    await oauthStore.setPending('jira', { state: 's1', url: 'https://auth.example/1', codeVerifier: 'v1', returnTo: 'chat' });
    expect((await oauthStore.getPending('jira')).returnTo).toBe('chat');
    const taken = await oauthStore.takePending('jira');
    expect(taken.codeVerifier).toBe('v1');
    expect(taken.returnTo).toBe('chat');
    expect(await oauthStore.takePending('jira')).toBeNull();
  });

  it('moves pre-005 user_preferences rows into the table and deletes them', async () => {
    await pool.query("INSERT INTO user_preferences (key, value) VALUES ('mcp.jira.oauth.tokens', $1), ('mcp.jira.oauth.accessibleResources', $2), ('mcp.jira.oauth.pendingState', $3)", [
      JSON.stringify({ access_token: 'jira-legacy', refresh_token: 'jira-rt' }),
      JSON.stringify([{ id: 'cloud-1', url: 'https://acme.atlassian.net' }]),
      JSON.stringify({ state: 'old' }),
    ]);
    expect((await oauthStore.getTokens('jira')).access_token).toBe('jira-legacy');
    expect(await oauthStore.getResources('jira')).toEqual([{ id: 'cloud-1', url: 'https://acme.atlassian.net' }]);
    const left = await pool.query("SELECT key FROM user_preferences WHERE key LIKE 'mcp.jira.oauth.%'");
    expect(left.rowCount).toBe(0);
  });

  it('serialises two concurrent refreshes so the token endpoint is called once', async () => {
    await oauthStore.saveTokens('notion', { access_token: 'old', refresh_token: 'r1', expires_at: Date.now() - 1000 });
    let calls = 0;
    // Same steps as oauthShared's refresh, run on two connections like the API and the worker would.
    const refresh = () => oauthStore.withRefreshLock('notion', async (locked) => {
      const current = locked.getTokens();
      if (!isTokenExpired(current)) return current;
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return locked.saveTokens({ access_token: `new-${calls}`, refresh_token: 'r2', expires_at: Date.now() + 3600_000 });
    });
    const [a, b] = await Promise.all([refresh(), refresh()]);
    expect(calls).toBe(1);
    expect(a.access_token).toBe('new-1');
    expect(b.access_token).toBe('new-1');
  });
});
