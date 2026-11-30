import sinon from 'sinon';
import legacyPreferenceRepository from '../../src/persistence/legacy/LegacyPreferenceRepository.js';
import settingsService from '../../src/services/settingsService.js';
import { GitHubClient } from '../../src/integrations/clients/GitHubClient.js';
import { NotionClient } from '../../src/integrations/clients/NotionClient.js';
import { JiraClient } from '../../src/integrations/clients/JiraClient.js';

describe('Integration clients use connected OAuth tokens', () => {
  let store;

  beforeEach(() => {
    store = new Map();
    sinon.stub(legacyPreferenceRepository, 'get').callsFake(async (key) => store.get(key) ?? null);
    sinon.stub(legacyPreferenceRepository, 'set').callsFake(async (key, value) => { store.set(key, value); });
    sinon.stub(settingsService, 'getCachedSettings').returns({
      mcp: {
        github: { token: 'ghp_static', owner: 'acme', repo: 'web' },
        notion: { apiKey: 'ntn_static' },
        jira: { url: 'https://acme.atlassian.net', email: 'em@acme.test', apiToken: 'static-api-token' },
      },
    });
  });

  afterEach(() => sinon.restore());

  describe('GitHubClient', () => {
    it('uses the PAT when OAuth is not connected', async () => {
      const creds = await new GitHubClient().resolveCredentials();
      expect(creds.authHeader).toBe('token ghp_static');
      expect(creds.authMode).toBeUndefined();
    });

    it('prefers the OAuth token and keeps owner/repo', async () => {
      store.set('mcp.github.oauth.tokens', { access_token: 'gho_oauth' });
      const creds = await new GitHubClient().resolveCredentials();
      expect(creds).toEqual(jasmine.objectContaining({ authHeader: 'Bearer gho_oauth', owner: 'acme', repo: 'web', authMode: 'oauth' }));
    });

    it('keeps an explicit token override', async () => {
      store.set('mcp.github.oauth.tokens', { access_token: 'gho_oauth' });
      const creds = await new GitHubClient().resolveCredentials({ token: 'ghp_explicit' });
      expect(creds.authHeader).toBe('token ghp_explicit');
    });

    it('sends the OAuth token on data calls', async () => {
      store.set('mcp.github.oauth.tokens', { access_token: 'gho_oauth' });
      const client = new GitHubClient();
      const get = sinon.stub().resolves({ data: [] });
      const factory = sinon.stub(client, 'createAxiosInstance').returns({ get });
      await client.getPullRequests();
      expect(factory.firstCall.args[0].Authorization).toBe('Bearer gho_oauth');
    });

    it('falls back to the PAT when the OAuth token expired and cannot refresh', async () => {
      store.set('mcp.github.oauth.tokens', { access_token: 'gho_old', expires_at: Date.now() - 1000 });
      const creds = await new GitHubClient().resolveCredentials();
      expect(creds.authHeader).toBe('token ghp_static');
    });
  });

  describe('NotionClient', () => {
    it('prefers the OAuth token over the integration secret', async () => {
      expect((await new NotionClient().resolveCredentials()).authHeader).toBe('Bearer ntn_static');
      store.set('mcp.notion.oauth.tokens', { access_token: 'ntn_oauth' });
      expect((await new NotionClient().resolveCredentials()).authHeader).toBe('Bearer ntn_oauth');
      expect((await new NotionClient().resolveCredentials({ apiKey: 'explicit' })).authHeader).toBe('Bearer explicit');
    });
  });

  describe('JiraClient', () => {
    it('uses Basic auth against the site when OAuth is not connected', async () => {
      const creds = await new JiraClient().resolveCredentials();
      expect(creds.url).toBe('https://acme.atlassian.net');
      expect(creds.authHeader).toMatch(/^Basic /);
    });

    it('uses the OAuth token against api.atlassian.com for the configured site', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'jira-oauth' });
      store.set('mcp.jira.oauth.accessibleResources', [
        { id: 'cloud-other', url: 'https://other.atlassian.net' },
        { id: 'cloud-acme', url: 'https://acme.atlassian.net/' },
      ]);
      const creds = await new JiraClient().resolveCredentials();
      expect(creds).toEqual(jasmine.objectContaining({
        url: 'https://api.atlassian.com/ex/jira/cloud-acme',
        authHeader: 'Bearer jira-oauth',
        authMode: 'oauth',
      }));
    });

    it('stays on the API token when no accessible site is known', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'jira-oauth' });
      const creds = await new JiraClient().resolveCredentials();
      expect(creds.url).toBe('https://acme.atlassian.net');
      expect(creds.authHeader).toMatch(/^Basic /);
    });

    it('keeps explicit credentials', async () => {
      store.set('mcp.jira.oauth.tokens', { access_token: 'jira-oauth' });
      store.set('mcp.jira.oauth.accessibleResources', [{ id: 'cloud-acme', url: 'https://acme.atlassian.net' }]);
      const creds = await new JiraClient().resolveCredentials({ url: 'https://explicit.atlassian.net' });
      expect(creds.url).toBe('https://explicit.atlassian.net');
    });
  });
});
