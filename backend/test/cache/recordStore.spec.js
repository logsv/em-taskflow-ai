import { queryRecords, readJiraRecords, readNotionTaskRecords, MAX_PAGE } from '../../src/cache/recordStore.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import notionClient from '../../src/integrations/clients/NotionClient.js';

const issue = (n, fields = {}) => ({ key: `ENG-${n}`, fields: { summary: `Ticket ${n}`, status: { name: 'To Do', statusCategory: { key: 'new' } }, ...fields } });

describe('recordStore', () => {
  describe('reading', () => {
    let entries;
    let ttls;
    let search;
    beforeEach(() => {
      entries = new Map();
      ttls = [];
      setToolResultCacheClientForTests({ get: async (k) => entries.get(k) ?? null, set: async (k, v, ex, ttl) => { ttls.push(ttl); entries.set(k, v); } });
      spyOn(jiraClient, 'getCredentials').and.returnValue({ url: 'https://acme.atlassian.net', projectKey: 'ENG' });
      search = spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: [issue(1), issue(2)], total: 2, more: false, complete: true });
    });
    afterEach(() => setToolResultCacheClientForTests(undefined));

    it('reads the source once in 5 minutes and keeps the time it was read', async () => {
      const first = await readJiraRecords('status = Blocked');
      const second = await readJiraRecords('status = Blocked');
      expect(search).toHaveBeenCalledTimes(1);
      expect(ttls).toEqual([300]);
      expect(second).toEqual(first);
      expect(Date.parse(first.readAt)).not.toBeNaN();
    });

    it('reads again for another search, site or project', async () => {
      await readJiraRecords('a');
      await readJiraRecords('b');
      jiraClient.getCredentials.and.returnValue({ url: 'https://other.atlassian.net', projectKey: 'ENG' });
      await readJiraRecords('a');
      expect(search).toHaveBeenCalledTimes(3);
    });

    it('reads live when Redis is down', async () => {
      setToolResultCacheClientForTests({ get: async () => { throw new Error('down'); }, set: async () => { throw new Error('down'); } });
      expect((await readJiraRecords('a')).records.length).toBe(2);
      expect((await readJiraRecords('a')).records.length).toBe(2);
      expect(search).toHaveBeenCalledTimes(2);
    });

    it('does not keep a read that broke off, and passes a failure on', async () => {
      search.and.resolveTo({ issues: [issue(1)], total: 9, more: true, complete: false, partialReason: 'page_failed' });
      expect(await readJiraRecords('a')).toEqual(jasmine.objectContaining({ total: 9, more: true, partialReason: 'page_failed' }));
      expect(entries.size).toBe(0);
      search.and.rejectWith(new Error('Jira is not connected'));
      await expectAsync(readJiraRecords('a')).toBeRejectedWithError(/not connected/);
    });

    it('does not copy a copy, which would be kept for longer than 5 minutes', async () => {
      const task = { title: 'Fix upload', status: 'To Do', priority: 'High', due: '2026-12-31', url: 'u1', database: 'Tasks' };
      const list = spyOn(notionClient, 'listOpenTasks').and.resolveTo({ tasks: [task], more: false, cachedAt: '2026-12-27T10:00:00.000Z' });
      expect((await readNotionTaskRecords()).readAt).toBe('2026-12-27T10:00:00.000Z');
      expect(entries.size).toBe(0);
      list.and.resolveTo({ tasks: [task], more: false, cachedAt: undefined });
      await readNotionTaskRecords();
      expect(entries.size).toBe(1);
    });
  });

  describe('queryRecords', () => {
    const now = new Date(2026, 11, 27, 15);
    const record = (n, extra = {}) => ({ ref: `ENG-${n}`, title: `Ticket ${n}`, status: 'To Do', done: false, priority: 'Medium', assignee: 'Alex', due_date: null, updated: null, blocked_by: null, ...extra });
    const set = (records, extra = {}) => ({ records, total: records.length, more: false, complete: true, readAt: now.toISOString(), ...extra });
    const refs = (result) => result.records.map((r) => r.ref);

    it('counts every record while returning only a short page', () => {
      const many = set(Array.from({ length: 430 }, (_, n) => record(n, { status: n < 130 ? 'Done' : 'To Do', assignee: n % 2 ? 'Alex' : null })));
      const res = queryRecords(many, { group_by: ['status', 'assignee'], limit: 3 });
      expect(res.found).toBe(430);
      expect(res.counts).toEqual({ status: { 'To Do': 300, Done: 130 }, assignee: { unassigned: 215, Alex: 215 } });
      expect(res.records.length).toBe(3);
    });

    it('filters by due date on whole days, and a done record is never overdue', () => {
      const due = set([
        record(1, { due_date: '2026-12-26' }), record(2, { due_date: '2026-12-26', done: true }), record(3, { due_date: '2026-12-27' }),
        record(4, { due_date: '2027-01-03' }), record(5, { due_date: '2027-01-04' }), record(6),
      ]);
      expect(refs(queryRecords(due, { overdue: true }, now))).toEqual(['ENG-1']);
      expect(refs(queryRecords(due, { due_within_days: 7 }, now))).toEqual(['ENG-3', 'ENG-4']);
    });

    it('combines filters and sorts the page', () => {
      const mixed = set([
        record(1, { priority: 'Low', title: 'Login page' }), record(2, { priority: 'High', title: 'Slow login' }),
        record(3, { priority: 'High', title: 'Login loop', assignee: null, blocked_by: 'ENG-9' }), record(4, { title: 'Billing' }),
      ]);
      expect(refs(queryRecords(mixed, { text: 'LOGIN', sort_by: 'priority' }))).toEqual(['ENG-2', 'ENG-3', 'ENG-1']);
      expect(refs(queryRecords(mixed, { assignee: 'unassigned', blocked: true }))).toEqual(['ENG-3']);
    });

    it('says when the source has more than was read', () => {
      const res = queryRecords(set([record(1)], { total: 5000, more: true, complete: false, partialReason: 'limit' }));
      expect(res).toEqual(jasmine.objectContaining({ found: 1, more: true, complete: false, partialReason: 'limit' }));
    });

    it('refuses an option it does not have, and a page that would fill the prompt', () => {
      expect(() => queryRecords(set([]), { owner: 'Alex' })).toThrowError();
      expect(() => queryRecords(set([]), { limit: MAX_PAGE + 1 })).toThrowError();
    });
  });
});
