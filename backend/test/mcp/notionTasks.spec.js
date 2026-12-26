import { NotionClient } from '../../src/integrations/clients/NotionClient.js';
import { setToolResultCacheClientForTests, TOOL_RESULT_TTL_SECONDS } from '../../src/cache/toolResultCache.js';
import { workItemsIn, renderWorkItems } from '../../src/agent/workItems.js';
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
      tasks: [{ title: 'Fix upload', status: 'To Do', priority: 'High', due: '2026-12-31', url: 'u1', database: 'Tasks' }], more: false, cachedAt: undefined,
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
      const list = renderWorkItems(workItemsIn([JSON.stringify({ tasks: again.tasks, cached_at: again.cachedAt, source: 'notion_live_api' })]), true);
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
