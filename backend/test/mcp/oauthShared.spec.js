import sinon from 'sinon';
import databaseService from '../../src/db/postgres.js';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import {
  OAUTH_STATE_TTL_MS,
  issueOAuthState,
  consumeOAuthState,
  getPendingOAuthState,
  withExpiry,
  isTokenExpired,
  resolveOAuthTokens,
  describeOAuthError,
} from '../../src/mcp/oauthShared.js';

describe('oauthShared', () => {
  let db;

  beforeEach(() => {
    db = stubOAuthStoreDb(sinon);
  });

  afterEach(() => sinon.restore());

  describe('state', () => {
    it('issues a state, embeds it in the URL and exposes it as pending', async () => {
      const { state, url } = await issueOAuthState('github', (s) => `https://example.test/auth?state=${s}`, { codeVerifier: 'v1' });
      expect(state).toMatch(/^[0-9a-f]{32}$/);
      expect(url).toBe(`https://example.test/auth?state=${state}`);
      const pending = await getPendingOAuthState('github');
      expect(pending.url).toBe(url);
    });

    it('stores the state only as a hash and the PKCE verifier not in plain text', async () => {
      const { state } = await issueOAuthState('github', () => 'u', { codeVerifier: 'verifier-secret' });
      const row = db.pending.get('github');
      expect(row.state_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.state_hash).not.toContain(state);
      expect(row.code_verifier_enc).not.toBe('verifier-secret');
      expect((await consumeOAuthState('github', state)).codeVerifier).toBe('verifier-secret');
    });

    it('consumes a matching state once and returns the stored verifier', async () => {
      const { state } = await issueOAuthState('jira', () => 'u', { codeVerifier: 'v2' });
      const pending = await consumeOAuthState('jira', state);
      expect(pending.codeVerifier).toBe('v2');
      await expectAsync(consumeOAuthState('jira', state)).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    });

    it('rejects a mismatched state and clears the pending request', async () => {
      await issueOAuthState('notion', () => 'u');
      await expectAsync(consumeOAuthState('notion', 'forged')).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
      expect(await getPendingOAuthState('notion')).toBeNull();
    });

    it('rejects a missing state', async () => {
      await issueOAuthState('notion', () => 'u');
      await expectAsync(consumeOAuthState('notion', '')).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    });

    it('rejects an expired state and hides it from pending', async () => {
      const { state } = await issueOAuthState('github', () => 'u');
      const later = Date.now() + OAUTH_STATE_TTL_MS + 1000;
      expect(await getPendingOAuthState('github', later)).toBeNull();
      await expectAsync(consumeOAuthState('github', state, later)).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    });
  });

  describe('token expiry', () => {
    it('adds expires_at only when expires_in is present', () => {
      expect(withExpiry({ access_token: 'a', expires_in: 3600 }, 1000).expires_at).toBe(1000 + 3600 * 1000);
      expect(withExpiry({ access_token: 'a' }).expires_at).toBeUndefined();
    });

    it('treats tokens as expired one minute early and never-expiring tokens as valid', () => {
      expect(isTokenExpired({ expires_at: 100000 }, 100000 - 30000)).toBeTrue();
      expect(isTokenExpired({ expires_at: 100000 }, 100000 - 120000)).toBeFalse();
      expect(isTokenExpired({ access_token: 'a' })).toBeFalse();
    });
  });

  describe('resolveOAuthTokens', () => {
    const provider = (requestRefresh = sinon.stub()) => ({ requestRefresh });
    const expired = () => Date.now() - 1000;

    it('reports disconnected without an access token', async () => {
      expect((await resolveOAuthTokens('x', provider())).status).toBe('disconnected');
    });

    it('returns valid tokens without refreshing', async () => {
      db.seed('x', { access_token: 'a' });
      const p = provider();
      const result = await resolveOAuthTokens('x', p);
      expect(result.status).toBe('connected');
      expect(result.tokens.access_token).toBe('a');
      expect(p.requestRefresh.called).toBeFalse();
    });

    it('refreshes expired tokens, stores the new token and keeps the old refresh token when none is returned', async () => {
      db.seed('x', { access_token: 'old', refresh_token: 'r', expires_at: expired() });
      const p = provider(sinon.stub().resolves({ access_token: 'new', expires_in: 3600 }));
      const result = await resolveOAuthTokens('x', p);
      expect(result.status).toBe('connected');
      expect(result.tokens.access_token).toBe('new');
      expect(p.requestRefresh.calledOnceWith('r')).toBeTrue();
      expect(db.tokens('x')).toEqual(jasmine.objectContaining({ access_token: 'new', refresh_token: 'r' }));
      expect(db.credentials.get('x').last_refreshed_at).not.toBeNull();
    });

    it('keeps stored resources and account fields across a refresh', async () => {
      db.seed('x', { access_token: 'old', refresh_token: 'r', expires_at: expired(), workspace_name: 'Acme' }, { resources: [{ id: 'site-1' }] });
      await resolveOAuthTokens('x', provider(sinon.stub().resolves({ access_token: 'new' })));
      expect(db.credentials.get('x').resources).toEqual([{ id: 'site-1' }]);
      expect(db.tokens('x').workspace_name).toBe('Acme');
    });

    it('runs a single refresh for concurrent callers', async () => {
      db.seed('concurrent', { access_token: 'old', refresh_token: 'r', expires_at: expired() });
      const refresh = sinon.stub().callsFake(() => new Promise((resolve) => setTimeout(() => resolve({ access_token: 'new' }), 5)));
      const p = provider(refresh);
      const [a, b] = await Promise.all([resolveOAuthTokens('concurrent', p), resolveOAuthTokens('concurrent', p)]);
      expect(a.tokens.access_token).toBe('new');
      expect(b.tokens.access_token).toBe('new');
      expect(refresh.calledOnce).toBeTrue();
    });

    it('does not call the token endpoint when another process refreshed while waiting for the lock', async () => {
      db.seed('raced', { access_token: 'old', refresh_token: 'r', expires_at: expired() });
      // The row read under the lock already holds the other process's fresh token.
      databaseService.getIntegrationCredential.callsFake(async (prov, opts = {}) => {
        if (opts.forUpdate) db.seed('raced', { access_token: 'theirs', refresh_token: 'r2', expires_at: Date.now() + 3600_000 });
        return db.credentials.get(prov) || null;
      });
      const refresh = sinon.stub();
      const result = await resolveOAuthTokens('raced', provider(refresh));
      expect(refresh.called).toBeFalse();
      expect(result.status).toBe('connected');
      expect(result.tokens.access_token).toBe('theirs');
    });

    it('reports expired when there is no refresh token or the refresh fails, and records why', async () => {
      db.seed('x', { access_token: 'a', expires_at: expired() });
      expect((await resolveOAuthTokens('x', provider())).status).toBe('expired');
      db.seed('y', { access_token: 'a', refresh_token: 'r', expires_at: expired() });
      const failing = provider(sinon.stub().rejects({ response: { status: 401, data: { error: 'invalid_grant' } } }));
      expect(await resolveOAuthTokens('y', failing)).toEqual({ status: 'expired', tokens: null });
      expect(db.credentials.get('y')).toEqual(jasmine.objectContaining({ status: 'expired', last_error: 'OAuth token request failed (HTTP 401): invalid_grant' }));
    });
  });

  it('describes token endpoint failures by status and error code only', () => {
    expect(describeOAuthError({ response: { status: 400, data: { error: 'invalid_grant', access_token: 'leak' } } }))
      .toBe('OAuth token request failed (HTTP 400): invalid_grant');
  });
});
