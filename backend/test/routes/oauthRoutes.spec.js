import express from 'express';
import supertest from 'supertest';
import sinon from 'sinon';
import axios from 'axios';
import v1Router from '../../src/routes/v1/index.js';
import apiRouter from '../../src/routes/api.js';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import settingsService from '../../src/services/settingsService.js';

describe('MCP OAuth routes (/mcp/<provider>/oauth/*)', () => {
  let request;
  let db;
  let settings;
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.FRONTEND_URL = 'http://localhost:3000';
    delete process.env.JIRA_API_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.NOTION_API_KEY;
    const app = express();
    app.use(express.json());
    app.use('/api/v1', v1Router);
    app.use('/api', apiRouter);
    request = supertest(app);

    db = stubOAuthStoreDb(sinon);
    sinon.stub(axios, 'delete').resolves({ status: 204 });
    settings = {
      llm: {},
      mcp: {
        jira: { oauth: { clientId: 'jira-id', clientSecret: 'jira-secret' } },
        github: { oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } },
        notion: { oauth: { clientId: 'nt-id', clientSecret: 'nt-secret' } },
      },
    };
    sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  for (const provider of ['jira', 'github', 'notion']) {
    describe(provider, () => {
      it('start returns an authorization URL with a state', async () => {
        const res = await request.get(`/api/v1/mcp/${provider}/oauth/start`);
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('redirect_required');
        expect(new URL(res.body.authorizationUrl).searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/);
      });

      it('callback with a valid state stores tokens and redirects to Admin Settings with success', async () => {
        const start = await request.get(`/api/mcp/${provider}/oauth/start`);
        const state = new URL(start.body.authorizationUrl).searchParams.get('state');
        sinon.stub(axios, 'post').resolves({ data: { access_token: `${provider}-token` } });
        sinon.stub(axios, 'get').resolves({ data: [{ id: 'cloud-1', url: 'https://acme.atlassian.net' }] });

        const res = await request.get(`/api/mcp/${provider}/oauth/callback`).query({ code: 'abc', state });
        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(`http://localhost:3000/admin?tab=settings&${provider}_oauth=success`);
        expect(db.tokens(provider).access_token).toBe(`${provider}-token`);

        const status = await request.get(`/api/v1/mcp/${provider}/oauth/status`);
        expect(status.body.authorized).toBeTrue();
        expect(status.body.oauthStatus).toBe('connected');
      });

      it('callback with a forged state redirects with invalid_state and stores nothing', async () => {
        await request.get(`/api/v1/mcp/${provider}/oauth/start`);
        const post = sinon.stub(axios, 'post');
        const res = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ code: 'abc', state: 'forged' });
        expect(res.headers.location).toBe(`http://localhost:3000/admin?tab=settings&${provider}_oauth=error&reason=invalid_state`);
        expect(post.called).toBeFalse();
        expect(db.tokens(provider)).toBeNull();
      });

      it('callback when the token exchange fails redirects with exchange_failed', async () => {
        const start = await request.get(`/api/v1/mcp/${provider}/oauth/start`);
        const state = new URL(start.body.authorizationUrl).searchParams.get('state');
        sinon.stub(axios, 'post').rejects(Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } }));
        const res = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ code: 'abc', state });
        expect(res.headers.location).toBe(`http://localhost:3000/admin?tab=settings&${provider}_oauth=error&reason=exchange_failed`);
      });

      it('callback reports a declined consent and a missing code without reflecting input', async () => {
        const denied = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ error: '<script>x</script>' });
        expect(denied.headers.location).toBe(`http://localhost:3000/admin?tab=settings&${provider}_oauth=error&reason=denied`);
        const missing = await request.get(`/api/v1/mcp/${provider}/oauth/callback`);
        expect(missing.headers.location).toBe(`http://localhost:3000/admin?tab=settings&${provider}_oauth=error&reason=missing_code`);
      });

      it('a declined zero-setup MCP connection is ended too and returns to chat', async () => {
        db.pending.set(`${provider}_mcp`, { provider: `${provider}_mcp`, state_hash: 'h', code_verifier_enc: null, authorization_url: 'u', return_to: 'chat', created_at: new Date() });
        const denied = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ error: 'access_denied' });
        expect(denied.headers.location).toBe(`http://localhost:3000/oauth/done?provider=${provider}&${provider}_oauth=error&reason=denied`);
        expect(db.pending.has(`${provider}_mcp`)).toBeFalse();
      });

      it('a callback without a code ends the pending request and returns where it started', async () => {
        await request.get(`/api/v1/mcp/${provider}/oauth/start`).query({ return_to: 'chat' });
        expect(db.pending.has(provider)).toBeTrue();
        const missing = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ state: 'anything' });
        expect(missing.headers.location).toBe(`http://localhost:3000/oauth/done?provider=${provider}&${provider}_oauth=error&reason=missing_code`);
        expect(db.pending.has(provider)).toBeFalse();
      });

      it('a connection started from chat returns to /oauth/done on success, failure and decline', async () => {
        const start = await request.get(`/api/v1/mcp/${provider}/oauth/start`).query({ return_to: 'chat' });
        expect(db.pending.get(provider).return_to).toBe('chat');
        const state = new URL(start.body.authorizationUrl).searchParams.get('state');
        sinon.stub(axios, 'post').resolves({ data: { access_token: `${provider}-token` } });
        sinon.stub(axios, 'get').resolves({ data: [{ id: 'cloud-1', url: 'https://acme.atlassian.net' }] });
        const ok = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ code: 'abc', state });
        expect(ok.headers.location).toBe(`http://localhost:3000/oauth/done?provider=${provider}&${provider}_oauth=success`);

        sinon.restore();
        sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
        db = stubOAuthStoreDb(sinon);
        const again = await request.get(`/api/v1/mcp/${provider}/oauth/start`).query({ return_to: 'chat' });
        const state2 = new URL(again.body.authorizationUrl).searchParams.get('state');
        sinon.stub(axios, 'post').rejects(Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } }));
        const failed = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ code: 'abc', state: state2 });
        expect(failed.headers.location).toBe(`http://localhost:3000/oauth/done?provider=${provider}&${provider}_oauth=error&reason=exchange_failed`);

        await request.get(`/api/v1/mcp/${provider}/oauth/start`).query({ return_to: 'chat' });
        const denied = await request.get(`/api/v1/mcp/${provider}/oauth/callback`).query({ error: 'access_denied' });
        expect(denied.headers.location).toBe(`http://localhost:3000/oauth/done?provider=${provider}&${provider}_oauth=error&reason=denied`);
        expect(db.pending.has(provider)).toBeFalse();
      });

      it('an unknown return_to falls back to Admin', async () => {
        await request.get(`/api/v1/mcp/${provider}/oauth/start`).query({ return_to: 'https://evil.example' });
        expect(db.pending.get(provider).return_to).toBe('admin');
      });

      it('disconnect clears the stored token', async () => {
        db.seed(provider, { access_token: 'x' });
        const res = await request.post(`/api/v1/mcp/${provider}/oauth/disconnect`);
        expect(res.status).toBe(200);
        expect(res.body.authorized).toBeFalse();
        expect(db.tokens(provider)).toBeNull();
      });
    });
  }

  it('start returns 400 with the setup message when the GitHub OAuth App is not configured', async () => {
    settings.mcp.github.oauth = { clientId: '', clientSecret: '' };
    const res = await request.get('/api/v1/mcp/github/oauth/start');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Missing GitHub OAuth App Client ID');
  });
});

describe('Google Calendar OAuth routes', () => {
  let request;
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.FRONTEND_URL = 'http://localhost:3000';
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'g-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'g-secret';
    const app = express();
    app.use(express.json());
    app.use('/api/v1', v1Router);
    request = supertest(app);
    stubOAuthStoreDb(sinon);
    sinon.stub(settingsService, 'getCachedSettings').returns({ mcp: {} });
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  it('is wired to start, callback and status', async () => {
    const start = await request.get('/api/v1/mcp/google/oauth/start');
    expect(start.status).not.toBe(404);
    const callback = await request.get('/api/v1/mcp/google/oauth/callback').query({ code: 'c', state: 'forged' });
    expect(callback.headers.location).toBe('http://localhost:3000/admin?tab=settings&google_oauth=error&reason=invalid_state');
    const status = await request.get('/api/v1/mcp/google/oauth/status');
    expect(status.status).not.toBe(404);
  });
});
