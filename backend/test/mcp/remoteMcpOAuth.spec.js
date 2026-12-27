import sinon from 'sinon';
import settingsService from '../../src/services/settingsService.js';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import { installFakeRemoteMcpServer } from '../mocks/remoteMcpServer.js';
import {
  startRemoteMcpOAuth, completeRemoteMcpOAuth, getRemoteMcpAccess, disconnectRemoteMcp,
} from '../../src/mcp/remoteMcpOAuth.js';
import { startJiraOAuthFlow, completeJiraOAuthFlow, getJiraOAuthStatus, disconnectJiraOAuth } from '../../src/mcp/jiraOAuth.js';
import { startNotionOAuthFlow, completeNotionOAuthFlow } from '../../src/mcp/notionOAuth.js';
import { generateCodeChallenge } from '../../src/mcp/oauthShared.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { notionClient } from '../../src/integrations/clients/NotionClient.js';
import { remoteMcpClient, parseToolResult } from '../../src/integrations/clients/RemoteMcpClient.js';

const REDIRECT = 'http://localhost:4000/api/v1/mcp/jira/oauth/callback';
const stateFrom = (url) => new URL(url).searchParams.get('state');
const textResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

describe('Zero-setup remote MCP OAuth (ADR-013)', () => {
  let db;
  let calls;
  let settings;
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    for (const k of ['JIRA_API_TOKEN', 'JIRA_BASE_URL', 'JIRA_OAUTH_CLIENT_ID', 'NOTION_API_KEY', 'NOTION_OAUTH_CLIENT_ID', 'NOTION_OAUTH_CLIENT_SECRET']) delete process.env[k];
    db = stubOAuthStoreDb(sinon);
    calls = installFakeRemoteMcpServer();
    settings = { mcp: { jira: { oauth: { redirectUrl: REDIRECT } }, notion: {}, github: {} } };
    sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
  });

  afterEach(async () => {
    await remoteMcpClient.closeSession('jira');
    await remoteMcpClient.closeSession('notion');
    sinon.restore();
    process.env = savedEnv;
  });

  it('registers itself once and starts authorization code + PKCE (S256) with state', async () => {
    const first = new URL(await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT }));
    expect(first.searchParams.get('code_challenge_method')).toBe('S256');
    expect(first.searchParams.get('state')).toMatch(/^[0-9a-f]{32}$/);
    expect(first.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(first.searchParams.get('scope')).toBe('read:me read:jira-work offline_access');
    expect(calls.register.length).toBe(1);
    expect(calls.register[0]).toEqual(jasmine.objectContaining({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }));

    await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT });
    expect(calls.register.length).toBe(1);
  });

  it('registers again when the callback URL changes', async () => {
    await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT });
    await startRemoteMcpOAuth('jira', { redirectUrl: 'http://localhost:4000/other/callback' });
    expect(calls.register.length).toBe(2);
  });

  it('exchanges the code with the stored verifier and stores tokens encrypted', async () => {
    const url = new URL(await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT, returnTo: 'chat' }));
    const result = await completeRemoteMcpOAuth('jira', 'the-code', url.searchParams.get('state'), { redirectUrl: REDIRECT });
    expect(result).toEqual(jasmine.objectContaining({ status: 'authorized', returnTo: 'chat' }));

    const exchange = calls.token[0];
    expect(exchange.code).toBe('the-code');
    expect(generateCodeChallenge(exchange.code_verifier)).toBe(url.searchParams.get('code_challenge'));
    expect(db.tokens('jira_mcp').access_token).toBe('at-authorization_code');
    expect(JSON.stringify(db.credentials.get('jira_mcp'))).not.toContain('at-authorization_code');
    expect(await getRemoteMcpAccess('jira')).toEqual({ status: 'connected', accessToken: 'at-authorization_code' });
  });

  it('rejects a forged state and uses a state only once', async () => {
    const url = await startRemoteMcpOAuth('notion', { redirectUrl: REDIRECT });
    await expectAsync(completeRemoteMcpOAuth('notion', 'c', 'forged', { redirectUrl: REDIRECT })).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    await expectAsync(completeRemoteMcpOAuth('notion', 'c', stateFrom(url), { redirectUrl: REDIRECT })).toBeRejectedWith(jasmine.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    expect(calls.token.length).toBe(0);
  });

  it('refreshes an expired token with the registered client', async () => {
    await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT });
    db.seed('jira_mcp', { access_token: 'old', refresh_token: 'rt-old', expires_at: Date.now() - 1000 });
    const access = await getRemoteMcpAccess('jira');
    expect(access).toEqual({ status: 'connected', accessToken: 'at-refresh_token' });
    expect(calls.token[0]).toEqual(jasmine.objectContaining({ grant_type: 'refresh_token', refresh_token: 'rt-old', client_id: 'client-1' }));
  });

  it('revokes at the provider on disconnect, forgets tokens and keeps the registration', async () => {
    await startRemoteMcpOAuth('jira', { redirectUrl: REDIRECT });
    db.seed('jira_mcp', { access_token: 'at', refresh_token: 'rt' });
    expect(await disconnectRemoteMcp('jira')).toEqual({ revoked: true });
    expect(calls.revoke.map((r) => r.token_type_hint)).toEqual(['refresh_token', 'access_token']);
    expect(db.credentials.get('jira_mcp')).toBeUndefined();
    expect(db.credentials.get('jira_mcp_client').account.client_id).toBe('client-1');
  });

  describe('Connect flows', () => {
    it('Jira Connect needs no client ID and completes through the remote server', async () => {
      const start = await startJiraOAuthFlow({ returnTo: 'admin' });
      expect(start).toEqual(jasmine.objectContaining({ status: 'redirect_required', mode: 'remote_mcp' }));
      expect(new URL(start.authorizationUrl).searchParams.get('client_id')).toBe('client-1');

      const done = await completeJiraOAuthFlow('code', stateFrom(start.authorizationUrl));
      expect(done.mode).toBe('remote_mcp');
      const status = await getJiraOAuthStatus();
      expect(status.authorized).toBeTrue();
      expect(status.connectMode).toBe('remote_mcp');
      expect(status.remoteMcp.status).toBe('connected');

      const off = await disconnectJiraOAuth();
      expect(off.revokedAtProvider).toBeTrue();
      expect((await getJiraOAuthStatus()).remoteMcp.status).toBe('disconnected');
    });

    it('Jira Connect keeps the Atlassian OAuth app flow when JIRA_OAUTH_CLIENT_ID is set', async () => {
      settings.mcp.jira.oauth.clientId = 'jira-app';
      const start = await startJiraOAuthFlow();
      expect(start.mode).toBeUndefined();
      expect(new URL(start.authorizationUrl).searchParams.get('client_id')).toBe('jira-app');
      expect(calls.register.length).toBe(0);
    });

    it('Notion Connect needs no client ID', async () => {
      const start = await startNotionOAuthFlow();
      expect(start.mode).toBe('remote_mcp');
      const done = await completeNotionOAuthFlow('code', stateFrom(start.authorizationUrl));
      expect(done.status).toBe('authorized');
      expect(db.tokens('notion_mcp').access_token).toBe('at-authorization_code');
    });
  });

  describe('Reads through the remote MCP server', () => {
    let toolCalls;
    beforeEach(() => {
      toolCalls = [];
      db.seed('jira_mcp', { access_token: 'mcp-jira' });
      db.seed('notion_mcp', { access_token: 'mcp-notion' });
      sinon.stub(remoteMcpClient, 'connectFn').value(async (name, url, token) => ({
        callTool: async ({ name: tool, arguments: args }) => {
          toolCalls.push({ name, tool, args, token });
          if (tool === 'getAccessibleAtlassianResources') return textResult([{ id: 'cloud-9', url: 'https://acme.atlassian.net' }]);
          if (tool === 'searchJiraIssuesUsingJql') return textResult({ issues: [{ key: 'ENG-1', fields: { summary: 'Fix login', status: { name: 'Blocked' } } }] });
          if (tool === 'getJiraIssue') return textResult({ key: args.issueIdOrKey, fields: { summary: 'Fix login' } });
          if (tool === 'notion-search') return textResult({ results: [{ id: 'p1', title: 'Working agreements', url: 'https://www.notion.so/p1', type: 'page' }] });
          if (tool === 'notion-fetch') return { content: [{ type: 'text', text: '# Working agreements\nReview PRs within a day' }] };
          return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
        },
        close: async () => {},
      }));
    });

    it('Jira search and issue reads use the MCP token when no API token is set', async () => {
      const res = await jiraClient.searchJql('status = Blocked');
      expect(res.issues[0].key).toBe('ENG-1');
      expect(res.total).toBe(1);
      expect(res.isLast).toBeNull(); // Atlassian sent neither a total nor isLast
      expect(await jiraClient.searchOpenIssues()).toEqual(jasmine.objectContaining({ more: false, complete: false }));
      const search = toolCalls.find((c) => c.tool === 'searchJiraIssuesUsingJql');
      expect(search).toEqual(jasmine.objectContaining({ token: 'mcp-jira', args: jasmine.objectContaining({ cloudId: 'cloud-9', jql: 'status = Blocked' }) }));
      expect((await jiraClient.getIssue('ENG-1')).key).toBe('ENG-1');
    });

    it('a search fails when nothing is connected, so it is not shown as zero records', async () => {
      sinon.stub(remoteMcpClient, 'isConnected').resolves(false);
      await expectAsync(jiraClient.searchJql('status = Blocked')).toBeRejectedWithError(/not connected/);
      await expectAsync(notionClient.search('agreements')).toBeRejectedWithError(/not connected/);
    });

    it('asks Atlassian for the next page', async () => {
      await jiraClient.searchJql('status = Blocked', { nextPageToken: 't1' });
      expect(toolCalls.at(-1).args.nextPageToken).toBe('t1');
    });

    it('Notion search and page reads are adapted to the REST shapes', async () => {
      const res = await notionClient.search('agreements', { pageSize: 100 });
      expect(toolCalls.at(-1).args.page_size).toBe(50); // the most Notion allows
      expect(res.results[0]).toEqual(jasmine.objectContaining({ id: 'p1', title: [{ plain_text: 'Working agreements' }] }));
      const page = await notionClient.getPageContent('p1');
      expect(page.title).toBe('Working agreements');
      expect(page.blocks[1].paragraph.rich_text[0].plain_text).toBe('Review PRs within a day');
    });

    it('an API token saved in settings still wins over the MCP connection', async () => {
      Object.assign(settings.mcp.jira, { url: 'https://acme.atlassian.net', apiToken: 'static-token' });
      const http = { get: sinon.stub().resolves({ data: { issues: [], total: 0 } }) };
      sinon.stub(jiraClient, 'createAxiosInstance').returns(http);
      await jiraClient.searchJql('status = Blocked');
      expect(http.get.calledOnce).toBeTrue();
      expect(toolCalls.length).toBe(0);
    });

    it('a tool error surfaces as an error, never as empty data', async () => {
      await expectAsync(remoteMcpClient.callTool('notion', 'no-such-tool')).toBeRejectedWithError(/MCP tool error: unknown tool/);
    });
  });

  it('parseToolResult reads JSON text, plain text and structured content', () => {
    expect(parseToolResult(textResult({ a: 1 }))).toEqual({ a: 1 });
    expect(parseToolResult({ content: [{ type: 'text', text: 'hello' }] })).toBe('hello');
    expect(parseToolResult({ structuredContent: { b: 2 }, content: [] })).toEqual({ b: 2 });
  });
});
