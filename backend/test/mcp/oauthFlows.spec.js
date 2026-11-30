import axios from 'axios';
import sinon from 'sinon';
import legacyPreferenceRepository from '../../src/persistence/legacy/LegacyPreferenceRepository.js';
import settingsService from '../../src/services/settingsService.js';
import { startJiraOAuthFlow, completeJiraOAuthFlow, getJiraOAuthStatus, disconnectJiraOAuth } from '../../src/mcp/jiraOAuth.js';
import { startGithubOAuthFlow, completeGithubOAuthFlow, getGithubOAuthStatus, disconnectGithubOAuth } from '../../src/mcp/githubOAuth.js';
import { startNotionOAuthFlow, completeNotionOAuthFlow, getNotionOAuthStatus, disconnectNotionOAuth } from '../../src/mcp/notionOAuth.js';
import { generateCodeChallenge } from '../../src/mcp/oauthShared.js';

function settingsWith(mcp) {
  return {
    llm: {},
    mcp: {
      jira: { apiToken: '', oauth: { clientId: 'jira-id', clientSecret: 'jira-secret', redirectUrl: 'http://localhost:4000/api/mcp/jira/oauth/callback' } },
      github: { token: '', oauth: { clientId: 'gh-id', clientSecret: 'gh-secret', redirectUrl: 'http://localhost:4000/api/mcp/github/oauth/callback' } },
      notion: { apiKey: '', oauth: { clientId: 'nt-id', clientSecret: 'nt-secret', redirectUrl: 'http://localhost:4000/api/mcp/notion/oauth/callback' } },
      ...mcp,
    },
  };
}

describe('MCP OAuth flows (Jira, GitHub, Notion)', () => {
  let store;
  let settings;
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    delete process.env.JIRA_API_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.NOTION_API_KEY;
    store = new Map();
    settings = settingsWith({});
    sinon.stub(legacyPreferenceRepository, 'get').callsFake(async (key) => store.get(key) ?? null);
    sinon.stub(legacyPreferenceRepository, 'set').callsFake(async (key, value) => { store.set(key, value); });
    sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  const stateFrom = (url) => new URL(url).searchParams.get('state');

  describe('Jira', () => {
    it('starts with state and PKCE, completes with the stored verifier and saves tokens + sites', async () => {
      const start = await startJiraOAuthFlow();
      expect(start.status).toBe('redirect_required');
      const url = new URL(start.authorizationUrl);
      expect(url.origin + url.pathname).toBe('https://auth.atlassian.com/authorize');
      expect(url.searchParams.get('client_id')).toBe('jira-id');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');

      const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'jira-at', refresh_token: 'jira-rt', expires_in: 3600 } });
      sinon.stub(axios, 'get').resolves({ data: [{ id: 'cloud-1', name: 'Acme', url: 'https://acme.atlassian.net' }] });

      const result = await completeJiraOAuthFlow('the-code', stateFrom(start.authorizationUrl));
      expect(result.status).toBe('authorized');
      const body = post.firstCall.args[1];
      expect(body.code).toBe('the-code');
      expect(generateCodeChallenge(body.code_verifier)).toBe(url.searchParams.get('code_challenge'));
      expect(store.get('mcp.jira.oauth.tokens').access_token).toBe('jira-at');
      expect(store.get('mcp.jira.oauth.tokens').expires_at).toBeGreaterThan(Date.now());

      const status = await getJiraOAuthStatus();
      expect(status.authorized).toBeTrue();
      expect(status.oauthStatus).toBe('connected');
      expect(status.mode).toBe('oauth_mcp');
      expect(status.resources[0].id).toBe('cloud-1');
    });

    it('rejects a callback with the wrong state without calling Atlassian', async () => {
      await startJiraOAuthFlow();
      const post = sinon.stub(axios, 'post');
      await expectAsync(completeJiraOAuthFlow('code', 'forged')).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
      expect(post.called).toBeFalse();
      expect(store.get('mcp.jira.oauth.tokens')).toBeUndefined();
    });

    it('surfaces a 401 from the token endpoint and stores nothing', async () => {
      const start = await startJiraOAuthFlow();
      sinon.stub(axios, 'post').rejects(Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } }));
      await expectAsync(completeJiraOAuthFlow('code', stateFrom(start.authorizationUrl))).toBeRejected();
      expect(store.get('mcp.jira.oauth.tokens')).toBeUndefined();
    });

    it('refreshes an expired token with the rotating refresh token', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'old', refresh_token: 'rt-1', expires_at: Date.now() - 1000 });
      const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'new', refresh_token: 'rt-2', expires_in: 3600 } });
      const status = await getJiraOAuthStatus();
      expect(status.oauthStatus).toBe('connected');
      expect(post.firstCall.args[1]).toEqual(jasmine.objectContaining({ grant_type: 'refresh_token', refresh_token: 'rt-1', client_id: 'jira-id' }));
      expect(store.get('mcp.jira.oauth.tokens').refresh_token).toBe('rt-2');
    });

    it('reports expired (not authorized) when the refresh fails', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'old', refresh_token: 'rt-1', expires_at: Date.now() - 1000 });
      sinon.stub(axios, 'post').rejects(Object.assign(new Error('bad'), { response: { status: 403, data: { error: 'invalid_grant' } } }));
      const status = await getJiraOAuthStatus();
      expect(status.oauthStatus).toBe('expired');
      expect(status.authorized).toBeFalse();
      expect((await startJiraOAuthFlow()).status).toBe('redirect_required');
    });

    it('disconnect clears only the Jira OAuth keys', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'a' });
      store.set('mcp.github.oauth.tokens', { access_token: 'gh' });
      await disconnectJiraOAuth();
      expect(store.get('mcp.jira.oauth.tokens')).toBeNull();
      expect(store.get('mcp.github.oauth.tokens').access_token).toBe('gh');
    });
  });

  describe('GitHub', () => {
    it('fails with a client-safe validation error when the OAuth App is not configured', async () => {
      settings = settingsWith({ github: { token: '', oauth: { clientId: '', clientSecret: '' } } });
      await expectAsync(startGithubOAuthFlow()).toBeRejectedWith(jasmine.objectContaining({ code: 'VALIDATION' }));
    });

    it('runs the OAuth App flow end to end with state and PKCE', async () => {
      const start = await startGithubOAuthFlow();
      const url = new URL(start.authorizationUrl);
      expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:4000/api/mcp/github/oauth/callback');
      expect((await getGithubOAuthStatus()).pendingAuthorizationUrl).toBe(start.authorizationUrl);

      const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'gho_abc', token_type: 'bearer', scope: 'repo' } });
      const result = await completeGithubOAuthFlow('gh-code', stateFrom(start.authorizationUrl));
      expect(result.status).toBe('authorized');
      expect(post.firstCall.args[0]).toBe('https://github.com/login/oauth/access_token');
      expect(post.firstCall.args[1]).toEqual(jasmine.objectContaining({ client_id: 'gh-id', client_secret: 'gh-secret', code: 'gh-code' }));
      expect(generateCodeChallenge(post.firstCall.args[1].code_verifier)).toBe(url.searchParams.get('code_challenge'));
      expect(post.firstCall.args[2].headers.Accept).toBe('application/json');

      const status = await getGithubOAuthStatus();
      expect(status).toEqual(jasmine.objectContaining({ authorized: true, oauthStatus: 'connected', mode: 'oauth', pendingAuthorizationUrl: null }));
    });

    it('treats an HTTP 200 error body from GitHub as a failure', async () => {
      const start = await startGithubOAuthFlow();
      sinon.stub(axios, 'post').resolves({ data: { error: 'bad_verification_code', error_description: 'The code passed is incorrect or expired.' } });
      await expectAsync(completeGithubOAuthFlow('stale', stateFrom(start.authorizationUrl)))
        .toBeRejectedWith(jasmine.objectContaining({ message: 'GitHub OAuth token request failed: bad_verification_code' }));
      expect(store.get('mcp.github.oauth.tokens')).toBeUndefined();
    });

    it('rejects a callback with an expired state', async () => {
      const start = await startGithubOAuthFlow();
      const pending = store.get('mcp.github.oauth.pendingState');
      store.set('mcp.github.oauth.pendingState', { ...pending, createdAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
      await expectAsync(completeGithubOAuthFlow('code', stateFrom(start.authorizationUrl)))
        .toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    });

    it('reports the static PAT as authorized without OAuth and not configured without either', async () => {
      expect((await getGithubOAuthStatus())).toEqual(jasmine.objectContaining({ authorized: false, mode: 'not_configured', githubToolCount: 0 }));
      settings = settingsWith({ github: { token: 'ghp_static', oauth: {} } });
      expect((await getGithubOAuthStatus())).toEqual(jasmine.objectContaining({ authorized: true, mode: 'static_token' }));
    });

    it('disconnect clears the GitHub token and pending request', async () => {
      store.set('mcp.github.oauth.tokens', { access_token: 'gho' });
      await disconnectGithubOAuth();
      expect(store.get('mcp.github.oauth.tokens')).toBeNull();
      expect((await getGithubOAuthStatus()).oauthStatus).toBe('disconnected');
    });
  });

  describe('Notion', () => {
    it('runs the public-integration flow with Basic client auth', async () => {
      const start = await startNotionOAuthFlow();
      const url = new URL(start.authorizationUrl);
      expect(url.origin + url.pathname).toBe('https://api.notion.com/v1/oauth/authorize');
      expect(url.searchParams.get('owner')).toBe('user');
      expect(url.searchParams.get('client_id')).toBe('nt-id');

      const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'ntn_oauth', workspace_name: 'Acme HQ', bot_id: 'b1' } });
      const result = await completeNotionOAuthFlow('nt-code', stateFrom(start.authorizationUrl));
      expect(result).toEqual(jasmine.objectContaining({ status: 'authorized', workspaceName: 'Acme HQ' }));
      expect(post.firstCall.args[0]).toBe('https://api.notion.com/v1/oauth/token');
      expect(post.firstCall.args[1]).toEqual({ grant_type: 'authorization_code', code: 'nt-code', redirect_uri: 'http://localhost:4000/api/mcp/notion/oauth/callback' });
      expect(post.firstCall.args[2].headers.Authorization).toBe(`Basic ${Buffer.from('nt-id:nt-secret').toString('base64')}`);

      const status = await getNotionOAuthStatus();
      expect(status).toEqual(jasmine.objectContaining({ authorized: true, oauthStatus: 'connected', mode: 'oauth', workspaceName: 'Acme HQ' }));
    });

    it('surfaces a 401 from the token endpoint', async () => {
      const start = await startNotionOAuthFlow();
      sinon.stub(axios, 'post').rejects(Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, data: { error: 'invalid_client' } } }));
      await expectAsync(completeNotionOAuthFlow('code', stateFrom(start.authorizationUrl))).toBeRejected();
      expect((await getNotionOAuthStatus()).oauthStatus).toBe('disconnected');
    });

    it('rejects a forged state', async () => {
      await startNotionOAuthFlow();
      await expectAsync(completeNotionOAuthFlow('code', 'forged')).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    });

    it('reports an integration secret as authorized so chat does not demand OAuth', async () => {
      settings = settingsWith({ notion: { apiKey: 'ntn_static', oauth: {} } });
      expect(await getNotionOAuthStatus()).toEqual(jasmine.objectContaining({ authorized: true, mode: 'static_token' }));
    });

    it('disconnect clears the Notion token', async () => {
      store.set('mcp.notion.oauth.tokens', { access_token: 'ntn' });
      await disconnectNotionOAuth();
      expect(store.get('mcp.notion.oauth.tokens')).toBeNull();
    });
  });
});
