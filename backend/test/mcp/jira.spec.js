import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { createNativeJiraTools } from '../../src/mcp/jira.js';

const jiraSearch = () => createNativeJiraTools().find((t) => t.name === 'jira_search');

describe('Jira MCP tools: an unavailable source is not zero data (E2E 2026-12-08)', () => {
  it('jira_search reports UNAVAILABLE with no counts or lists when the call fails', async () => {
    spyOn(jiraClient, 'searchJql').and.rejectWith(new Error('Jira not configured'));
    const out = JSON.parse(await jiraSearch().func({}));
    expect(out.status).toBe('UNAVAILABLE');
    expect(out.message).toContain('Jira not configured');
    for (const field of ['total', 'issues', 'blocked_tickets', 'missed_deadline_tickets']) {
      expect(out[field]).toBeUndefined();
    }
  });

  it('jira_search returns the live total and issues when the call succeeds', async () => {
    spyOn(jiraClient, 'searchJql').and.resolveTo({ total: 1, issues: [{ key: 'ENG-2', fields: { summary: 'Waiting', status: { name: 'Blocked' } } }] });
    const out = JSON.parse(await jiraSearch().func({}));
    expect(out.total).toBe(1);
    expect(out.issues[0]).toEqual(jasmine.objectContaining({ key: 'ENG-2', status: 'Blocked' }));
  });
});

describe('JiraClient.getClosedSprints (Agile REST API)', () => {
  const sprint = (id, completeDate) => ({ id, name: `Sprint ${id}`, state: 'closed', startDate: '2026-01-01T00:00:00.000Z', completeDate });
  let routes;
  let calls;

  beforeEach(() => {
    calls = [];
    spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: 'PHX' });
    spyOn(jiraClient, 'createAxiosInstance').and.returnValue({
      get: async (url, config = {}) => {
        calls.push({ url, params: config.params });
        const route = routes.find(([re]) => re.test(url));
        if (!route) throw new Error(`unexpected ${url}`);
        return { data: route[1](config.params || {}) };
      },
    });
    routes = [
      [/\/board$/, () => ({ values: [{ id: 7, name: 'PHX board' }] })],
      [/\/board\/7\/configuration$/, () => ({ estimation: { type: 'field', field: { fieldId: 'customfield_10026' } } })],
      [/\/board\/7\/sprint$/, (p) => (p.startAt === 0
        ? { values: [sprint(1, '2026-01-10T00:00:00.000Z'), sprint(2, '2026-01-24T00:00:00.000Z'), sprint(3, '2026-02-07T00:00:00.000Z')], isLast: false }
        : { values: [sprint(4, '2026-02-21T00:00:00.000Z'), sprint(5, '2026-03-07T00:00:00.000Z'), sprint(6, '2026-03-21T00:00:00.000Z')], isLast: true })],
      [/\/sprint\/\d+\/issue$/, () => ({ issues: [{ key: 'PHX-1', fields: { customfield_10026: 3 } }], total: 1 })],
    ];
  });

  it('reads the five most recently closed sprints of the project board with the board estimation field', async () => {
    const res = await jiraClient.getClosedSprints({ limit: 5 });
    expect(res.board).toEqual({ id: 7, name: 'PHX board' });
    expect(res.estimation_field).toBe('customfield_10026');
    expect(res.sprints.map((s) => s.id)).toEqual([6, 5, 4, 3, 2]);
    expect(res.sprints.every((s) => s.complete)).toBeTrue();
    expect(calls[0].params).toEqual(jasmine.objectContaining({ type: 'scrum', projectKeyOrId: 'PHX' }));
    const issueCall = calls.find((c) => /\/issue$/.test(c.url));
    expect(issueCall.params.jql).toBe('statusCategory = Done');
    expect(issueCall.params.fields).toContain('customfield_10026');
  });

  it('marks a sprint incomplete when its Done list is longer than the pages read', async () => {
    routes[3] = [/\/sprint\/\d+\/issue$/, () => ({ issues: Array.from({ length: 100 }, (_, i) => ({ key: `PHX-${i}`, fields: {} })), total: 900 })];
    const res = await jiraClient.getClosedSprints({ limit: 1 });
    expect(res.sprints[0].complete).toBeFalse();
  });

  it('does not pick a board when the site has several and no project key is set', async () => {
    jiraClient.resolveCredentials.and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: '' });
    routes[0] = [/\/board$/, () => ({ values: [{ id: 7 }, { id: 8 }] })];
    expect(await jiraClient.getClosedSprints()).toEqual({ board: null, reason: 'multiple_scrum_boards' });
  });

  it('returns null without API credentials', async () => {
    jiraClient.resolveCredentials.and.resolveTo({ url: '', authHeader: '' });
    expect(await jiraClient.getClosedSprints()).toBeNull();
  });

  it('throws when Jira answers with an error, so the tool reports it unavailable', async () => {
    routes[0] = [/\/board$/, () => { throw Object.assign(new Error('Request failed'), { response: { status: 401 } }); }];
    await expectAsync(jiraClient.getClosedSprints()).toBeRejected();
  });
});

describe('JiraClient.searchJql with a project key', () => {
  it('keeps ORDER BY outside the project filter and asks for due dates and links', async () => {
    const get = jasmine.createSpy('get').and.resolveTo({ data: { issues: [], total: 0 } });
    spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: 'PHX' });
    spyOn(jiraClient, 'createAxiosInstance').and.returnValue({ get });
    await jiraClient.searchJql('status = "To Do" OR status = Blocked ORDER BY priority DESC');
    const { params } = get.calls.mostRecent().args[1];
    expect(params.jql).toBe('project = "PHX" AND (status = "To Do" OR status = Blocked) ORDER BY priority DESC');
    expect(params.fields).toContain('duedate,issuelinks');
    await jiraClient.searchJql('');
    expect(get.calls.mostRecent().args[1].params.jql).toBe('project = "PHX" order by created DESC');
  });

  describe('search address', () => {
    const connect = (get, post) => {
      spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: '' });
      spyOn(jiraClient, 'createAxiosInstance').and.returnValue({ get, post });
    };

    it('uses the current Jira Cloud search, and asks for the total when there are more pages', async () => {
      const get = jasmine.createSpy('get').and.resolveTo({ data: { issues: [{ key: 'A-1' }], isLast: false, nextPageToken: 't' } });
      const post = jasmine.createSpy('post').and.resolveTo({ data: { count: 57 } });
      connect(get, post);
      expect((await jiraClient.searchJql('status = Blocked ORDER BY priority DESC')).total).toBe(57);
      expect(get.calls.allArgs().map(([url]) => url)).toEqual(['https://acme.atlassian.net/rest/api/3/search/jql']);
      expect(post).toHaveBeenCalledOnceWith('https://acme.atlassian.net/rest/api/3/search/approximate-count', { jql: 'status = Blocked' });
      post.and.rejectWith(new Error('count failed'));
      expect((await jiraClient.searchJql('status = Blocked')).issues.length).toBe(1);
      await jiraClient.searchJql('');
      expect(get.calls.mostRecent().args[1].params.jql).toBe('created is not EMPTY order by created DESC');
    });

    it('falls back to the older search on Jira Server, but not on other errors', async () => {
      const fail = (status) => Object.assign(new Error(String(status)), { response: { status } });
      const get = jasmine.createSpy('get').and.callFake(async (url) => {
        if (url.endsWith('/search/jql')) throw fail(404);
        return { data: { issues: [], total: 3 } };
      });
      connect(get);
      expect((await jiraClient.searchJql('status = Blocked')).total).toBe(3);
      get.and.rejectWith(fail(401));
      await expectAsync(jiraClient.searchJql('status = Blocked')).toBeRejected();
    });
  });
});
