import sinon from 'sinon';
import axios from 'axios';
import settingsService from '../../src/services/settingsService.js';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import { checkIntegrationAccess, describeBlockedIntegrations } from '../../src/mcp/integrationAuth.js';
import { requiredIntegrations } from '../../src/capabilities/registry.js';

describe('integrationAuth: what a chat question can use before tools run', () => {
  let db;
  let settings;
  let savedEnv;

  const configure = (github = {}, extra = {}) => {
    settings = { mcp: { github: { owner: 'acme', repo: 'web', ...github }, jira: {}, notion: {}, ...extra } };
  };

  beforeEach(() => {
    savedEnv = { ...process.env };
    for (const k of ['GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_BASE_URL', 'NOTION_API_KEY', 'GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET', 'NOTION_OAUTH_CLIENT_ID', 'NOTION_OAUTH_CLIENT_SECRET', 'JIRA_OAUTH_CLIENT_ID']) delete process.env[k];
    db = stubOAuthStoreDb(sinon);
    configure();
    sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  it('needs nothing when OAuth is connected', async () => {
    configure({ oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } });
    db.seed('github', { access_token: 'gho_live' });
    expect(await checkIntegrationAccess(['github'])).toEqual([]);
  });

  it('needs nothing when only a static token is set and OAuth was never connected', async () => {
    configure({ token: 'ghp_static' });
    expect(await checkIntegrationAccess(['github'])).toEqual([]);
  });

  it('asks to connect (blocking) when the OAuth app is configured but not connected, returning to chat', async () => {
    configure({ oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } });
    const [req] = await checkIntegrationAccess(['github']);
    expect(req).toEqual(jasmine.objectContaining({ provider: 'github', label: 'GitHub', reason: 'disconnected', blocking: true }));
    expect(new URL(req.authorizationUrl).origin).toBe('https://github.com');
    expect(db.pending.get('github').return_to).toBe('chat');
  });

  it('asks to reconnect without blocking when OAuth expired but a static token still works', async () => {
    configure({ token: 'ghp_static', oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } });
    db.seed('github', { access_token: 'gho_old', expires_at: Date.now() - 1000 });
    const [req] = await checkIntegrationAccess(['github']);
    expect(req).toEqual(jasmine.objectContaining({ provider: 'github', reason: 'expired', blocking: false }));
    expect(req.authorizationUrl).toContain('github.com/login/oauth/authorize');
  });

  it('says "not set up" (blocking, no URL) when GitHub has nothing configured', async () => {
    const [req] = await checkIntegrationAccess(['github']);
    expect(req).toEqual(jasmine.objectContaining({ provider: 'github', reason: 'not_configured', blocking: true, authorizationUrl: null }));
  });

  it('offers the zero-setup MCP connection for Notion and Jira when nothing is configured (ADR-013)', async () => {
    const reqs = await checkIntegrationAccess(['notion', 'jira']);
    expect(reqs.map((r) => r.provider).sort()).toEqual(['jira', 'notion']);
    for (const req of reqs) {
      expect(req).toEqual(jasmine.objectContaining({ reason: 'disconnected', blocking: true }));
      const url = new URL(req.authorizationUrl);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('client_id')).toMatch(/^client-/);
    }
  });

  it('needs nothing when the zero-setup Notion MCP connection is connected', async () => {
    db.seed('notion_mcp', { access_token: 'mcp-at' });
    expect(await checkIntegrationAccess(['notion'])).toEqual([]);
  });

  it('reports a Jira token that reaches no site as needing a reconnect', async () => {
    settings = { mcp: { jira: { oauth: { clientId: 'jira-id' } }, github: {}, notion: {} } };
    db.seed('jira', { access_token: 'jira-oauth' });
    sinon.stub(axios, 'get').resolves({ data: [] });
    const [req] = await checkIntegrationAccess(['jira']);
    expect(req).toEqual(jasmine.objectContaining({ provider: 'jira', reason: 'error', blocking: true }));
  });

  it('never blocks a question when the check itself fails', async () => {
    const databaseService = (await import('../../src/db/postgres.js')).default;
    databaseService.getIntegrationCredential.rejects(new Error('db down'));
    databaseService.withTransaction.rejects(new Error('db down'));
    configure({ oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } });
    databaseService.setOAuthPendingState.rejects(new Error('db down'));
    expect(await checkIntegrationAccess(['github'])).toEqual([]);
  });

  it('ignores providers without OAuth (calendar, slack) and de-duplicates', async () => {
    configure({ token: 'ghp_static' });
    expect(await checkIntegrationAccess(['github', 'github', 'calendar', 'slack'])).toEqual([]);
  });

  it('maps planned domains to the integrations they need', () => {
    expect(requiredIntegrations(['delivery', 'dora'])).toEqual(['github', 'jira']);
    expect(requiredIntegrations(['notion', 'critic', 'sbi'])).toEqual(['notion']);
    expect(requiredIntegrations(['rag'])).toEqual([]);
  });

  it('describes blocked integrations and only promises a retry when a connect link exists', () => {
    const connect = describeBlockedIntegrations([{ provider: 'github', label: 'GitHub', reason: 'disconnected', authorizationUrl: 'u' }]);
    expect(connect).toBe('I need GitHub to answer this.');
    const expired = describeBlockedIntegrations([
      { provider: 'jira', label: 'Jira', reason: 'expired', authorizationUrl: 'u' },
      { provider: 'github', label: 'GitHub', reason: 'disconnected', authorizationUrl: 'u' },
    ]);
    expect(expired).toBe('I need Jira and GitHub to answer this.');
    const setup = describeBlockedIntegrations([{ provider: 'notion', label: 'Notion', reason: 'not_configured', authorizationUrl: null }]);
    expect(setup).toBe("Notion isn't set up yet. Ask your admin.");
    const mixed = describeBlockedIntegrations([
      { provider: 'github', label: 'GitHub', reason: 'disconnected', authorizationUrl: 'u' },
      { provider: 'notion', label: 'Notion', reason: 'not_configured', authorizationUrl: null },
    ]);
    expect(mixed).toBe("I need GitHub to answer this. Notion isn't set up yet. Ask your admin.");
  });
});
