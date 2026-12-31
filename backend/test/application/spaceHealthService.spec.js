import settingsService from '../../src/services/settingsService.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { notionClient } from '../../src/integrations/clients/NotionClient.js';
import { checkJiraSpace, checkNotionSection, findNotionPages } from '../../src/application/spaceHealth/spaceHealthService.js';

describe('Jira space check', () => {
  const issue = (key) => ({ key, self: `https://j/rest/${key}`, fields: { summary: key, assignee: null, updated: new Date().toISOString(), issuetype: { name: 'Task' } } });
  const point = async () => ({ content: JSON.stringify({ read_next: 'none', points: ['EN-1', 'EN-2'].map((record) => ({ record, text: `Nobody is assigned to ${record}.` })) }) });
  let noField; // how this connection answers for a field that does not exist
  let page;

  beforeEach(() => {
    noField = async () => ({ issues: [] });
    page = { issues: [issue('EN-1'), issue('EN-2')], total: 2, isLast: true };
    spyOn(settingsService, 'initialize').and.resolveTo();
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    spyOn(jiraClient, 'getCredentials').and.returnValue({ url: 'https://j', projectKey: 'EN' });
    spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => {
      if (jql.includes('"Story Points"') && !jql.includes('statusCategory')) return { issues: [issue('EN-1')], isLast: true };
      if (jql.includes('is not EMPTY OR') || /is EMPTY OR/.test(jql)) return noField();
      if (jql.includes('Flagged')) return { issues: [], isLast: true };
      if (jql.includes('is not EMPTY')) return { issues: [issue('EN-2')], isLast: true };
      return page;
    });
  });
  const estimate = (health) => health.problems.find((p) => p.key === 'no_estimate');

  it('counts the open tickets and links the main ones', async () => {
    const health = await checkJiraSpace({ transport: point });
    expect(health.points).toEqual(['EN-1', 'EN-2'].map((id) => jasmine.objectContaining({ id, url: `https://j/browse/${id}` })));
    expect(estimate(health).items.map((i) => i.label)).toEqual(['EN-1 EN-1']);
    expect([health.scope, health.gaps]).toEqual(['Jira project EN', []]);
    // A field the site does not have must not be part of the search.
    const search = jiraClient.searchJql.calls.allArgs().map(([q]) => q).find((q) => q.includes('statusCategory') && q.includes('Story Points'));
    expect(search).not.toContain('Story point estimate');
  });

  it('treats a refused field (400) like a missing one', async () => {
    noField = async () => { throw Object.assign(new Error('no field'), { response: { status: 400 } }); };
    expect(estimate(await checkJiraSpace({ transport: point })).count).toBe(1);
  });

  it('says that estimates were not checked when that read fails', async () => {
    noField = async () => { throw new Error('502'); };
    const health = await checkJiraSpace({ transport: point });
    expect(estimate(health).count).toBeNull();
    expect(health.gaps[0]).toContain('Estimates were not checked');
  });

  it('states a partial read', async () => {
    page = { ...page, isLast: false };
    expect((await checkJiraSpace({ transport: point })).gaps[0]).toContain('more open tickets than the 2');
  });

  it('keeps the counts when the model gives no answer, and fails when Jira does', async () => {
    const health = await checkJiraSpace({ transport: async () => { throw new Error('fetch failed'); } });
    expect([health.points, health.checked]).toEqual([null, 2]);
    jiraClient.isReadable.and.resolveTo(false);
    await expectAsync(checkJiraSpace()).toBeRejectedWith(jasmine.objectContaining({ code: 'INTEGRATION_UNAVAILABLE' }));
  });
});

describe('Notion section check', () => {
  const ID = '2eaa0568-ace4-80df-98ee-e4bc56ba6280';
  const section = { title: 'Team', url: null, pages: [{ title: 'Team', url: 'https://n/1', editedAt: '2020-01-01T00:00:00Z' }], tasks: [], unread: [], notReached: 0, otherDatabases: [], partialDatabases: [], firstViewOnly: false, nested: false };
  const point = async () => ({ content: JSON.stringify({ read_next: 'none', points: [{ record: 'page 1', text: 'Team is old.' }] }) });

  beforeEach(() => {
    spyOn(settingsService, 'initialize').and.resolveTo();
    spyOn(notionClient, 'isReadable').and.resolveTo(true);
  });

  it('names a page by its title and always says what cannot be seen', async () => {
    spyOn(notionClient, 'readSection').and.resolveTo(section);
    const health = await checkNotionSection(ID, { transport: point });
    expect(health.points).toEqual([{ id: 'page 1', label: 'Team', url: 'https://n/1', text: 'Team is old.' }]);
    expect(health.gaps).toEqual([jasmine.stringContaining('not shared with this app')]);
  });

  it('states every gap of the read', async () => {
    const task = { title: 'A', url: null, database: 'Tasks', status: 'New', due: undefined, hasOwner: undefined };
    spyOn(notionClient, 'readSection').and.resolveTo({ ...section, tasks: [task], unread: ['Private'], notReached: 3, otherDatabases: ['Books'], partialDatabases: ['Backlog'], firstViewOnly: true, nested: true });
    const gaps = (await checkNotionSection(ID, { transport: point })).gaps.join(' ');
    for (const part of ['"Private"', '3 more pages', '"Books"', '"Backlog"', 'without a person column', 'without a due date column', 'first view hides', 'toggles']) expect(gaps).toContain(part);
  });

  it('refuses something that is not a page ID, and reports a page that cannot be read', async () => {
    const read = spyOn(notionClient, 'readSection').and.rejectWith(new Error('no access'));
    await expectAsync(checkNotionSection('../users')).toBeRejectedWith(jasmine.objectContaining({ code: 'VALIDATION' }));
    expect(read).not.toHaveBeenCalled();
    await expectAsync(checkNotionSection(ID)).toBeRejectedWith(jasmine.objectContaining({ code: 'INTEGRATION_UNAVAILABLE' }));
  });

  it('offers only pages to choose from', async () => {
    spyOn(notionClient, 'search').and.resolveTo({ results: [{ object: 'page', id: ID, title: [{ plain_text: 'Team' }] }, { object: 'database', id: 'x', title: [] }] });
    expect(await findNotionPages(' team ')).toEqual({ pages: [{ id: ID, title: 'Team' }] });
  });
});
