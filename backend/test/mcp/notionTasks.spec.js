import { NotionClient, notionClient } from '../../src/integrations/clients/NotionClient.js';
import { setToolResultCacheClientForTests, TOOL_RESULT_TTL_SECONDS } from '../../src/cache/toolResultCache.js';
import { describeWorkItems, workItemsIn, renderWorkItems } from '../../src/agent/workItems.js';
import { createNativeNotionTools } from '../../src/mcp/notion.js';
import { remoteMcpClient } from '../../src/integrations/clients/RemoteMcpClient.js';

const database = (schema) => ({ title: ' Tasks', text: `${schema ? `<data-source-state>\n${JSON.stringify({ schema, url: 'collection://1' })}\n</data-source-state>` : ''}\n<view url="view://1">\n{"displayProperties":["Status","Task name","Due"]}\n</view>` });
const SCHEMA = { Tasks: { type: 'title' }, Status: { type: 'text' }, Priority: { type: 'text' }, Due: { type: 'date' } };

describe('Notion tasks over the zero-setup connection', () => {
  let client;
  let schema;
  beforeEach(() => {
    schema = SCHEMA;
    client = new NotionClient();
    spyOn(client, 'resolveCredentials').and.resolveTo({ authHeader: '' });
    spyOn(remoteMcpClient, 'isConnected').and.resolveTo(true);
    spyOn(remoteMcpClient, 'callTool').and.callFake(async (name, tool) => ({
      'notion-search': { results: [{ id: 'db', type: 'database', title: 'Tasks' }, { id: 'page', type: 'page', title: 'My task notes' }] },
      'notion-fetch': database(schema),
      'notion-query-data-sources': { results: [
        { url: 'u1', Tasks: 'Fix upload', Status: 'To Do', Priority: 'High', 'date:Due:start': '2026-12-31', 'Task name': 'Fix upload' },
        { url: 'u2', Tasks: 'Old work', Status: 'Done', Priority: 'Low' },
      ], has_more: false },
    }[tool]));
  });

  it('returns the rows that are not done, and never a page', async () => {
    expect(await client.listOpenTasks()).toEqual({
      tasks: [{ title: 'Fix upload', status: 'To Do', priority: 'High', due: '2026-12-31', assignee: null, url: 'u1', database: 'Tasks' }], more: false, cachedAt: undefined,
    });
  });

  describe('with people', () => {
    const ID = '00000000-0000-4000-8000-000000000001';
    let users;
    beforeEach(() => {
      users = async () => ({ results: [{ id: ID, name: 'Priya Sharma' }], has_more: false });
      remoteMcpClient.callTool.and.callFake(async (name, tool) => ({
        'notion-search': async () => ({ results: [{ id: 'db', type: 'database', title: 'Tasks' }] }),
        'notion-fetch': async () => database({ ...SCHEMA, Owner: { type: 'person' } }),
        'notion-query-data-sources': async () => ({ results: [{ url: 'u1', Tasks: 'Fix upload', Status: 'To Do', Owner: `["user://${ID}"]` }], has_more: false }),
        'notion-get-users': () => users(),
      }[tool]()));
    });

    it('shows their names instead of their IDs', async () => {
      expect((await client.listOpenTasks()).tasks[0].assignee).toBe('Priya Sharma');
    });

    it('treats the assignee as unknown when the names cannot be read', async () => {
      users = async () => { throw new Error('refused'); };
      expect((await client.listOpenTasks()).tasks[0].assignee).toBeNull();
    });
  });

  it('leaves out a database that does not say which rows are open', async () => {
    schema = { Name: { type: 'title' }, Tags: { type: 'multi_select' } };
    expect((await client.listOpenTasks()).tasks).toEqual([]);
  });

  it('reads a view over several databases, which has no property types', async () => {
    schema = null;
    expect((await client.listOpenTasks()).tasks[0].title).toBe('Fix upload');
  });

  it('reads through the saved view, which has no query allowance to use up', async () => {
    await client.listOpenTasks();
    expect(remoteMcpClient.callTool.calls.mostRecent().args[2]).toEqual({ data: { mode: 'view', view_url: 'view://1', page_size: 100 } });
  });

  it('queries a database instead of reporting no rows when there is no integration secret', async () => {
    expect((await client.queryDatabase('db')).results.length).toBe(2);
  });

  describe('with more rows than one page', () => {
    let secondPage;
    beforeEach(() => {
      secondPage = async () => ({ results: [{ url: 'u3', Tasks: 'Third', Status: 'To Do' }], has_more: false });
      remoteMcpClient.callTool.and.callFake(async (name, tool, args) => {
        if (tool === 'notion-search') return { results: [{ id: 'db', type: 'database', title: 'Tasks' }] };
        if (tool === 'notion-fetch') return database(SCHEMA);
        if (args.data.start_cursor) return secondPage(args.data.start_cursor);
        return { results: [{ url: 'u1', Tasks: 'First', Status: 'To Do' }], has_more: true, next_cursor: 'c1' };
      });
    });

    it('reads them all', async () => {
      const { tasks, more } = await client.listOpenTasks();
      expect(tasks.map((t) => t.title)).toEqual(['First', 'Third']);
      expect(more).toBeFalse();
    });

    it('says that there are more when the next page fails', async () => {
      secondPage = async () => { throw new Error('allowance used up'); };
      const { tasks, more, partialReason } = await client.listOpenTasks();
      expect(tasks.length).toBe(1);
      expect(more).toBeTrue();
      expect(partialReason).toBe('page_failed');
    });
  });

  it('reads every page with an integration secret too', async () => {
    client.resolveCredentials.and.resolveTo({ authHeader: 'Bearer x' });
    const page = (name) => ({ url: name, properties: { Name: { type: 'title', title: [{ plain_text: name }] }, Status: { type: 'status', status: { name: 'To Do' } } } });
    const post = jasmine.createSpy('post').and.callFake(async (url, body) => ({
      data: body.start_cursor ? { results: [page('B')], has_more: false } : { results: [page('A')], has_more: true, next_cursor: 'c1' },
    }));
    spyOn(client, 'createAxiosInstance').and.returnValue({ post });
    const read = await client.databaseRows({ id: 'db', title: [], properties: { Name: { type: 'title' }, Status: { type: 'status' } } });
    expect(read.rows.map((r) => r.Name)).toEqual(['A', 'B']);
    expect(read.more).toBeFalse();
  });

  it('fails when Notion is not connected, so it is not shown as zero tasks', async () => {
    remoteMcpClient.isConnected.and.resolveTo(false);
    await expectAsync(client.listOpenTasks()).toBeRejectedWithError(/not connected/);
  });

  describe('with Redis', () => {
    const queries = () => remoteMcpClient.callTool.calls.allArgs().filter(([, tool]) => tool === 'notion-query-data-sources').length;
    let ttl;
    beforeEach(() => {
      const store = new Map();
      setToolResultCacheClientForTests({ get: async (k) => store.get(k) ?? null, set: async (k, v, ex, seconds) => { ttl = seconds; store.set(k, v); } });
    });
    afterEach(() => setToolResultCacheClientForTests(undefined));

    it('asks Notion once and says when the copy was read', async () => {
      expect((await client.listOpenTasks()).cachedAt).toBeUndefined();
      const again = await client.listOpenTasks();
      expect(queries()).toBe(1);
      expect(ttl).toBeLessThanOrEqual(TOOL_RESULT_TTL_SECONDS);
      const list = renderWorkItems(workItemsIn([JSON.stringify({ tasks: again.tasks, read_at: again.cachedAt, source: 'notion_live_api' })]), true);
      expect(list).toContain(`Read at ${again.cachedAt.slice(11, 16)} UTC`);
    });

    it('does not keep a refused query', async () => {
      const answer = remoteMcpClient.callTool.and;
      answer.rejectWith(new Error('allowance used up'));
      await expectAsync(remoteMcpClient.notionDatabaseRows('db')).toBeRejectedWithError(/allowance/);
      await expectAsync(remoteMcpClient.notionDatabaseRows('db')).toBeRejectedWithError(/allowance/);
    });
  });
});

describe('notion_list_tasks filters', () => {
  const task = (title, due, assignee) => ({ title, status: 'To Do', priority: null, due, assignee, url: title, database: 'Tasks' });
  let tasks;
  const list = async (args) => {
    const result = JSON.parse(await createNativeNotionTools().find((t) => t.name === 'notion_list_tasks').invoke(args));
    return { titles: result.tasks.map((t) => t.title), total: result.total, note: result.note };
  };
  beforeEach(() => {
    tasks = [task('Late', '2020-01-01', 'Priya Sharma, Sam'), task('Later', '2999-01-01', 'Alex'), task('Undated', null, null)];
    spyOn(notionClient, 'listOpenTasks').and.callFake(async () => ({ tasks, more: false }));
  });

  it('returns and counts only the matching tasks, and says which could not be judged', async () => {
    expect(await list({ overdue: true })).toEqual({ titles: ['Late'], total: 1, note: '1 of the 3 open tasks have no due date and are left out.' });
    expect(await list({ assignee: 'Priya' })).toEqual({ titles: ['Late'], total: 1, note: '1 of the 3 open tasks have no assignee and are left out.' });
    expect(await list({ assignee: 'Priya Rao' })).toEqual(jasmine.objectContaining({ total: 0 }));
    expect(await list({})).toEqual({ titles: ['Late', 'Later', 'Undated'], total: 3, note: undefined });
  });

  it('shows all tasks for "mine" when nothing says whose they are, and says so', async () => {
    tasks = [task('A', null, null)];
    expect(await list({ assignee: 'Vik', mine: true })).toEqual({ titles: ['A'], total: 1, note: jasmine.stringContaining('not limited to you') });
    expect(await list({ assignee: 'Priya' })).toEqual({ titles: [], total: 0, note: '1 of the 1 open tasks have no assignee and are left out.' });
  });

  it('puts the note in the answer, also when no task matches', () => {
    const groups = workItemsIn([JSON.stringify({ tasks: [], total: 0, counts: {}, counted: 0, note: '1 of the 1 open tasks have no due date and are left out.', source: 'notion_live_api' })]);
    expect(renderWorkItems(groups, true)).toContain('none found. 1 of the 1 open tasks have no due date');
    expect(describeWorkItems(groups)).toContain('no due date');
  });
});
