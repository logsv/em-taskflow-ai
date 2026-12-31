import settingsService from '../../src/services/settingsService.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { checkJiraSpace } from '../../src/application/spaceHealth/spaceHealthService.js';

describe('Jira space check', () => {
  const issue = (key) => ({ key, self: `https://j/rest/${key}`, fields: { summary: key, assignee: null, updated: new Date().toISOString(), issuetype: { name: 'Task' } } });
  const point = async () => ({ content: JSON.stringify({ read_next: 'none', points: [{ record: 'EN-1', text: 'Nobody is assigned to EN-1.' }] }) });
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
    expect(health.points).toEqual([jasmine.objectContaining({ id: 'EN-1', url: 'https://j/browse/EN-1' })]);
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
