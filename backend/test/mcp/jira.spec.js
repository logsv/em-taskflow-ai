import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { createNativeJiraTools } from '../../src/mcp/jira.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';
import { SEARCH_OPTIONS } from '../../src/agent/integrationOptions.js';
import { describeWorkItems, renderWorkItems, workItemsIn } from '../../src/agent/workItems.js';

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

describe('JiraClient.searchAll', () => {
  const issues = (from, n) => Array.from({ length: n }, (_, i) => ({ key: `A-${from + i}` }));
  let search;
  beforeEach(() => { search = spyOn(jiraClient, 'searchJql'); });

  it('follows every page on Jira Cloud', async () => {
    search.and.returnValues(
      Promise.resolve({ issues: issues(0, 100), isLast: false, nextPageToken: 't1', total: 130 }),
      Promise.resolve({ issues: issues(100, 30), isLast: true }),
    );
    const res = await jiraClient.searchAll('x');
    expect(res.issues.length).toBe(130);
    expect(res).toEqual(jasmine.objectContaining({ total: 130, more: false, complete: true }));
    expect(search.calls.argsFor(1)).toEqual(['x', { maxResults: 100, nextPageToken: 't1' }]);
  });

  it('follows every page on Jira Server, which counts instead', async () => {
    search.and.callFake(async (_, { startAt = 0 }) => ({ issues: issues(startAt, startAt ? 20 : 100), total: 120 }));
    expect(await jiraClient.searchAll('x')).toEqual(jasmine.objectContaining({ total: 120, more: false, complete: true }));
    expect(search.calls.argsFor(1)[1].startAt).toBe(100);
  });

  it('stops at the limit and says that there is more', async () => {
    search.and.callFake(async (_, { maxResults }) => ({ issues: issues(search.calls.count() * 1000, maxResults), isLast: false, nextPageToken: `t${search.calls.count()}`, total: 5000 }));
    const res = await jiraClient.searchAll('x', { limit: 250 });
    expect(res.issues.length).toBe(250);
    expect(res).toEqual(jasmine.objectContaining({ total: 5000, more: true, complete: false, partialReason: 'limit' }));
  });

  it('is not complete when Jira repeats a page instead of sending the next one', async () => {
    search.and.resolveTo({ issues: issues(0, 100), total: 250 });
    expect(await jiraClient.searchAll('x')).toEqual(jasmine.objectContaining({ total: 250, more: true, complete: false, partialReason: 'no_next_page' }));
    expect(search).toHaveBeenCalledTimes(2);
  });

  it('keeps what it read when a later page fails, and fails when the first one does', async () => {
    search.and.returnValues(Promise.resolve({ issues: issues(0, 100), isLast: false, nextPageToken: 't1', total: 130 }), Promise.reject(new Error('timeout')));
    expect(await jiraClient.searchAll('x')).toEqual(jasmine.objectContaining({ total: 130, more: true, complete: false, partialReason: 'page_failed' }));
    search.and.rejectWith(new Error('401'));
    await expectAsync(jiraClient.searchAll('x')).toBeRejectedWithError('401');
  });

  it('sends the page position to both Jira search addresses', async () => {
    search.and.callThrough();
    const get = jasmine.createSpy('get').and.callFake(async (url) => {
      if (url.endsWith('/search/jql')) throw Object.assign(new Error('404'), { response: { status: 404 } });
      return { data: { issues: [], total: 0 } };
    });
    spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: '' });
    spyOn(jiraClient, 'createAxiosInstance').and.returnValue({ get });
    await jiraClient.searchJql('x', { nextPageToken: 't1', startAt: 100 });
    expect(get.calls.argsFor(0)[1].params.nextPageToken).toBe('t1');
    expect(get.calls.argsFor(1)[1].params.startAt).toBe(100);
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

describe('jira_get_sprint_report', () => {
  const report = async (input = {}) => JSON.parse(await createNativeJiraTools().find((t) => t.name === 'jira_get_sprint_report').invoke(input));
  const ticket = (n, status, key, extra = {}) => ({ key: `PHX-${n}`, fields: { status: { name: status, statusCategory: { key } }, ...extra } });

  describe('with API credentials', () => {
    let routes;
    let calls;
    const active = (id) => ({ id, name: `PHX Sprint ${id}`, state: 'active', startDate: '2026-12-20', endDate: '2027-01-03' });
    beforeEach(() => {
      calls = [];
      spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: 'https://acme.atlassian.net', authHeader: 'Basic x', projectKey: 'PHX' });
      spyOn(jiraClient, 'createAxiosInstance').and.returnValue({
        get: async (url, { params = {} } = {}) => {
          calls.push({ url, params });
          return { data: Object.entries(routes).find(([end]) => url.endsWith(end))[1](params) };
        },
      });
      routes = {
        '/board': () => ({ values: [{ id: 7, name: 'PHX board', type: 'simple' }, { id: 8, name: 'Support', type: 'kanban' }], isLast: true }),
        '/configuration': () => ({ estimation: { type: 'field', field: { fieldId: 'cf_9' } } }),
        '/board/7/sprint': () => ({ values: [active(2)], isLast: true }),
        '/issue': ({ startAt }) => ({ issues: startAt ? [ticket(100, 'To Do', 'new')] : Array.from({ length: 100 }, (_, n) => ticket(n, n < 40 ? 'Done' : 'In Review', n < 40 ? 'done' : 'indeterminate', { cf_9: 0.5 })), total: 101 }),
      };
    });

    it('counts every ticket and sums the points the board estimates in', async () => {
      expect((await report()).sprints).toEqual([{
        name: 'PHX Sprint 2', start_date: '2026-12-20', end_date: '2027-01-03',
        tickets: { total: 101, done: 40, by_status: { Done: 40, 'In Review': 60, 'To Do': 1 } },
        points: { committed_points: 50, completed_points: 20, tickets_without_points: 1 },
        more: false,
      }]);
      expect(calls.find((c) => c.url.endsWith('/board/7/sprint')).params.state).toBe('active');
    });

    it('says that points are not available when the board does not estimate', async () => {
      routes['/configuration'] = () => ({ estimation: { type: 'none' } });
      const out = await report();
      expect(out.sprints[0].points).toBeNull();
      expect(out.notes.join()).toContain('no estimation field');
    });

    it('does not guess between boards or invent a sprint', async () => {
      routes['/board/7/sprint'] = () => ({ values: [], isLast: true });
      expect((await report()).status).toBe('NO_ACTIVE_SPRINT');
      routes['/board/7/sprint'] = () => { throw Object.assign(new Error('The board does not support sprints'), { response: { status: 400 } }); };
      expect((await report()).status).toBe('NO_ACTIVE_SPRINT');
      routes['/board'] = () => ({ values: [{ id: 7, name: 'A', type: 'scrum' }, { id: 9, name: 'B', type: 'scrum' }], isLast: true });
      expect(await report()).toEqual(jasmine.objectContaining({ status: 'SEVERAL_BOARDS', boards: ['A', 'B'] }));
    });

    it('reports the sprint that is named, and does not pass an active one off as another', async () => {
      routes['/board/7/sprint'] = () => ({ values: [active(2), active(3)], isLast: true });
      expect((await report({ sprint_id: 'Sprint 3' })).sprints.map((s) => s.name)).toEqual(['PHX Sprint 3']);
      const out = await report({ sprint_id: 'Sprint 1' });
      expect(out).toEqual(jasmine.objectContaining({ status: 'NOT_AN_ACTIVE_SPRINT', active_sprints: ['PHX Sprint 2', 'PHX Sprint 3'] }));
      expect(out.sprints).toBeUndefined();
    });

    it('is unavailable when Jira cannot be read', async () => {
      routes['/board'] = () => { throw new Error('timeout'); };
      const out = await report();
      expect(out.status).toBe('UNAVAILABLE');
      expect(out.sprints).toBeUndefined();
    });
  });

  describe('with the one-click connection', () => {
    let search;
    beforeEach(() => {
      spyOn(jiraClient, 'resolveCredentials').and.resolveTo({ url: '', authHeader: '' });
      search = spyOn(jiraClient, 'searchJql');
    });

    it('reports each active sprint found on the tickets and names what is missing', async () => {
      const cf_5 = [{ id: 1, name: 'Sprint 1', state: 'closed', boardId: 3 }, { id: 2, name: 'Sprint 2', state: 'active', boardId: 3, startDate: '2026-12-20', endDate: '2027-01-03' }];
      search.and.resolveTo({ issues: [ticket(1, 'Done', 'done', { cf_4: ['x'], cf_5 }), ticket(2, 'To Do', 'new', { cf_5 }), ticket(3, 'To Do', 'new', { cf_5: [{ id: 9, name: 'Data 4', state: 'active', boardId: 6 }] })], isLast: true });
      const out = await report();
      expect(search.calls.mostRecent().args[1].fields).toEqual(['cf_5']);
      expect(out.sprints).toEqual([
        { name: 'Sprint 2', start_date: '2026-12-20', end_date: '2027-01-03', tickets: { total: 2, done: 1, by_status: { Done: 1, 'To Do': 1 } }, points: null, more: false },
        { name: 'Data 4', start_date: null, end_date: null, tickets: { total: 1, done: 0, by_status: { 'To Do': 1 } }, points: null, more: false },
      ]);
      expect(out.notes.join()).toContain('one-click Jira connection cannot read');
    });

    it('says when no ticket is in an active sprint', async () => {
      search.and.resolveTo({ issues: [], isLast: true });
      expect((await report()).status).toBe('NO_ACTIVE_SPRINT');
    });
  });
});

describe('jira_search for a chat question (every ticket, ADR-016)', () => {
  const open = (n, extra = {}) => ({ key: `ENG-${n}`, fields: { summary: `Ticket ${n}`, status: { name: n % 2 ? 'To Do' : 'Doing', statusCategory: { key: n % 2 ? 'new' : 'indeterminate' } }, priority: { name: 'Medium' }, issuetype: { name: 'Task' }, assignee: { displayName: 'Alex' }, ...extra } });
  let search;
  const ask = async (options) => jiraSearch().invoke((await SEARCH_OPTIONS.jira.build(options)).args);
  const answer = (issues, extra = {}) => ({ issues, total: issues.length, more: false, complete: true, ...extra });

  beforeEach(() => {
    const entries = new Map();
    setToolResultCacheClientForTests({ get: async (k) => entries.get(k) ?? null, set: async (k, v) => { entries.set(k, v); } });
    spyOn(jiraClient, 'getCredentials').and.returnValue({ url: 'https://acme.atlassian.net', projectKey: '' });
    const many = Array.from({ length: 430 }, (_, n) => open(n));
    many[429] = open(429, { priority: { name: 'Highest' }, issuetype: { name: 'Bug' }, duedate: '2020-01-01' });
    search = spyOn(jiraClient, 'searchAll').and.resolveTo(answer(many));
  });
  afterEach(() => setToolResultCacheClientForTests(undefined));

  it('counts all 430 tickets and returns the most urgent 50', async () => {
    const out = JSON.parse(await ask({ status: 'open' }));
    expect(out.total).toBe(430);
    expect(out.counts.status).toEqual({ Doing: 215, 'To Do': 215 });
    expect(out.issues.length).toBe(50);
    expect(out.issues[0].key).toBe('ENG-429');
    const groups = workItemsIn([JSON.stringify(out)]);
    expect(describeWorkItems(groups)).toContain('Jira: 430 records found.\nJira by status: 215 Doing, 215 To Do.');
    expect(renderWorkItems(groups, true)).toContain('**Jira (50 of 430)**\n215 Doing, 215 To Do · 429 Medium priority, 1 Highest priority · 430 Alex. Read at');
  });

  it('answers follow-up questions about open work from the same read', async () => {
    await ask({ status: 'open' });
    expect(JSON.parse(await ask({ status: 'to_do' })).total).toBe(215);
    expect(JSON.parse(await ask({ status: 'open', issue_type: 'Bug', priority: 'Highest' })).total).toBe(1);
    expect(JSON.parse(await ask({ overdue: true })).issues.map((i) => i.key)).toEqual(['ENG-429']);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('searches Jira for what the kept tickets cannot answer', async () => {
    await ask({ status: 'done', within_days: 7 });
    await ask({ status: 'open', text: 'login' });
    expect(search.calls.allArgs().map(([jql]) => jql)).toEqual([
      'statusCategory = Done AND resolved >= -7d ORDER BY updated DESC',
      'statusCategory != Done AND text ~ "login" ORDER BY updated DESC',
    ]);
  });

  it('searches for the question itself when there are too many open tickets to read', async () => {
    search.and.callFake(async (jql) => (jql.includes('priority = High') ? answer([open(1, { priority: { name: 'High' } })]) : answer([open(1)], { total: 5000, more: true, complete: false, partialReason: 'limit' })));
    expect(JSON.parse(await ask({ status: 'open', priority: 'High' }))).toEqual(jasmine.objectContaining({ total: 1, more: false }));
    const groups = workItemsIn([await ask({ status: 'open' })]);
    expect(describeWorkItems(groups)).toContain('at least 5000 records found. Only 1 were read');
    expect(renderWorkItems(groups, false)).toContain('**Jira**: Jira has more than was read, so the counts cover only the 1 items read. Read at');
  });

  it('is unavailable, not empty, when Jira cannot be read, and the answer says so', async () => {
    search.and.rejectWith(new Error('Jira is not connected'));
    const text = await ask({ status: 'open' });
    expect(JSON.parse(text).status).toBe('UNAVAILABLE');
    expect(renderWorkItems(workItemsIn([text]), false)).toBe('**Jira**: could not be read, so its items are missing here.');
  });

  it('gives the model a text that does not grow with the number of tickets or people', async () => {
    const size = async (n) => {
      setToolResultCacheClientForTests(null);
      search.and.resolveTo(answer(Array.from({ length: n }, (_, i) => open(i, { priority: { name: 'High' }, assignee: { displayName: `Person ${i % 60}` } }))));
      return describeWorkItems(workItemsIn([await ask({ status: 'open' })])).length;
    };
    expect(await size(1000)).toBeLessThan((await size(100)) + 60);
  });
});
