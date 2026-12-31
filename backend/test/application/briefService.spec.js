import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';
import settingsService from '../../src/services/settingsService.js';
import { githubClient } from '../../src/integrations/clients/GitHubClient.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';
import { prepareBrief } from '../../src/application/people/briefService.js';

describe('1-on-1 brief', () => {
  const DAY = 86400000;
  const at = (days) => new Date(Date.now() + days * DAY).toISOString();
  const ana = { id: 'mem_ana', displayName: 'Ana', email: 'ana@x.io', githubUsername: 'ana-g', jiraEmail: 'ana@x.io' };
  const me = { id: 'mem_me', displayName: 'Me', email: 'me@x.io' };
  const issue = (key, category) => ({ key, self: `https://j/rest/${key}`, fields: { summary: key, created: at(-1), status: { name: category, statusCategory: { key: category } } } });
  let prompts;
  let searches;
  const run = (id = 'mem_ana', points = [{ record: 'E-1', text: 'E-1 is in progress.' }]) => prepareBrief(id, {
    transport: async (_route, { messages, jsonSchema }) => {
      prompts.push(messages.map((m) => m.content).join('\n'));
      // The schema asks for a point per record; a repeated one is dropped, so the result shows only the points given here.
      const repeats = Array.from({ length: jsonSchema.properties.points.minItems - points.length }, () => points[0]);
      return { content: JSON.stringify({ read_next: 'none', points: [...points, ...repeats] }) };
    },
  });

  beforeEach(() => {
    prompts = [];
    searches = { jira: [], github: [] };
    spyOn(settingsService, 'initialize').and.resolveTo();
    spyOn(identityService, 'getAllMembers').and.resolveTo([ana, me]);
    spyOn(identityService, 'getOwnerMember').and.resolveTo(me);
    spyOn(databaseService, 'listActionItems').and.resolveTo([]);
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 't', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'getPullRequests').and.resolveTo([]);
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map());
    spyOn(githubClient, 'searchIssues').and.callFake(async (q) => { searches.github.push(q); return { total_count: 1, items: [{ number: 5, title: 'Login', html_url: 'https://g/5' }] }; });
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => {
      searches.jira.push(jql);
      if (jql.includes('Flagged')) return { issues: [], total: 0 };
      return { issues: [jql.includes('statusCategory = Done') ? issue('E-0', 'done') : issue('E-1', 'indeterminate')], total: 1 };
    });
    spyOn(googleCalendarClient, 'resolveCredentials').and.resolveTo({ apiKey: 'k' });
    spyOn(googleCalendarClient, 'getEvents').and.resolveTo([{ start: { dateTime: at(-20) }, attendees: [{ email: 'me@x.io', self: true }, { email: 'ana@x.io' }] }]);
  });

  it('counts finished work from the last 1-on-1 and links each point', async () => {
    const brief = await run();
    const since = at(-20).slice(0, 10);
    expect(searches.jira.find((q) => q.includes('statusCategory = Done'))).toContain(`statusCategoryChangedDate >= "${since}"`);
    expect(searches.github).toEqual([`is:pr is:merged author:ana-g merged:>=${since}`]);
    expect(brief.points).toEqual([{ id: 'E-1', url: 'https://j/browse/E-1', text: 'E-1 is in progress.', label: 'E-1' }]);
    expect([brief.finished.tickets.items[0].key, brief.finished.pullRequests.items[0].number]).toEqual(['E-0', 5]);
    expect(prompts[0]).toContain('The last 1-on-1 was 20 days ago.');
    expect(brief.notChecked).toEqual([]);
  });

  it('names every source that failed and still makes a brief from the rest', async () => {
    googleCalendarClient.getEvents.and.rejectWith(new Error('down'));
    githubClient.searchIssues.and.resolveTo({ total_count: 0, items: [], incomplete_results: true });
    const brief = await run();
    expect(brief.notChecked).toEqual(['1-on-1 dates', 'Merged pull requests']);
    expect(brief.points.length).toBe(1);
    expect(Math.round((Date.now() - Date.parse(brief.since)) / DAY)).toBe(14);
    expect(prompts[0]).toContain('The date of the last 1-on-1 is not known.');
  });

  it('names an action item by its title, and leaves out one about a ticket that is listed', async () => {
    databaseService.listActionItems.and.callFake(async ({ status }) => (status === 'PENDING' ? [
      { id: 'a1', title: 'Blocked ticket E-1', assigneeName: 'Ana', externalReference: { url: 'https://j/browse/E-1' } },
      { id: 'a2', title: 'Write the runbook', assigneeName: 'Ana' },
    ] : []));
    const { points, considered } = await run('mem_ana', [{ record: 'action 1', text: 'The runbook is open.' }]);
    expect(points).toEqual([{ id: 'action 1', url: null, text: 'The runbook is open.', label: 'Write the runbook' }]);
    expect(considered).toBe(4);
    expect(prompts[0]).not.toContain('Blocked ticket E-1');
  });

  it('refuses the owner, and fails openly when the model cannot be reached', async () => {
    await expectAsync(run('mem_me')).toBeRejectedWith(jasmine.objectContaining({ code: 'VALIDATION' }));
    await expectAsync(prepareBrief('mem_ana', { transport: async () => { throw new Error('fetch failed'); } })).toBeRejectedWith(jasmine.objectContaining({ code: 'LLM_UNAVAILABLE' }));
  });
});
