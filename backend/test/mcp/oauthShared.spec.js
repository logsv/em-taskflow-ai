import sinon from 'sinon';
import legacyPreferenceRepository from '../../src/persistence/legacy/LegacyPreferenceRepository.js';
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
  let store;

  beforeEach(() => {
    store = new Map();
    sinon.stub(legacyPreferenceRepository, 'get').callsFake(async (key) => store.get(key) ?? null);
    sinon.stub(legacyPreferenceRepository, 'set').callsFake(async (key, value) => { store.set(key, value); });
  });

  afterEach(() => sinon.restore());

  describe('state', () => {
    it('issues a state, embeds it in the URL and exposes it as pending', async () => {
      const { state, url } = await issueOAuthState('github', (s) => `https://example.test/auth?state=${s}`, { codeVerifier: 'v1' });
      expect(state).toMatch(/^[0-9a-f]{32}$/);
      expect(url).toBe(`https://example.test/auth?state=${state}`);
      const pending = await getPendingOAuthState('github');
      expect(pending.url).toBe(url);
      expect(pending.codeVerifier).toBe('v1');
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
    const provider = (tokens, refreshTokens = sinon.stub()) => ({ tokens: async () => tokens, refreshTokens });

    it('reports disconnected without an access token', async () => {
      expect((await resolveOAuthTokens('x', provider(null))).status).toBe('disconnected');
    });

    it('returns valid tokens without refreshing', async () => {
      const p = provider({ access_token: 'a' });
      const result = await resolveOAuthTokens('x', p);
      expect(result).toEqual({ status: 'connected', tokens: { access_token: 'a' } });
      expect(p.refreshTokens.called).toBeFalse();
    });

    it('refreshes expired tokens', async () => {
      const p = provider({ access_token: 'old', refresh_token: 'r', expires_at: 1 }, sinon.stub().resolves({ access_token: 'new' }));
      const result = await resolveOAuthTokens('x', p);
      expect(result).toEqual({ status: 'connected', tokens: { access_token: 'new' } });
      expect(p.refreshTokens.calledOnceWith('r')).toBeTrue();
    });

    it('runs a single refresh for concurrent callers', async () => {
      const refresh = sinon.stub().callsFake(() => new Promise((resolve) => setTimeout(() => resolve({ access_token: 'new' }), 5)));
      const p = provider({ access_token: 'old', refresh_token: 'r', expires_at: 1 }, refresh);
      const [a, b] = await Promise.all([resolveOAuthTokens('concurrent', p), resolveOAuthTokens('concurrent', p)]);
      expect(a.tokens.access_token).toBe('new');
      expect(b.tokens.access_token).toBe('new');
      expect(refresh.calledOnce).toBeTrue();
    });

    it('reports expired when there is no refresh token or the refresh fails', async () => {
      expect((await resolveOAuthTokens('x', provider({ access_token: 'a', expires_at: 1 }))).status).toBe('expired');
      const failing = provider({ access_token: 'a', refresh_token: 'r', expires_at: 1 }, sinon.stub().rejects({ response: { status: 401, data: { error: 'invalid_grant' } } }));
      expect(await resolveOAuthTokens('y', failing)).toEqual({ status: 'expired', tokens: null });
    });
  });

  it('describes token endpoint failures by status and error code only', () => {
    expect(describeOAuthError({ response: { status: 400, data: { error: 'invalid_grant', access_token: 'leak' } } }))
      .toBe('OAuth token request failed (HTTP 400): invalid_grant');
  });
});
