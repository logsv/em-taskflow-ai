import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';
import { closablePrefixes, harvestDoraAndDeliveryActivity, harvestPeopleAndCadenceActivity, synthesizeAuditAndActionItemsActivity } from '../../src/temporal/activities.js';

const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();

describe('Audit reads live delivery data', () => {
  const ticket = (key, fields) => ({ key, fields: { summary: key, status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, created: ago(1), ...fields } });
  let search;

  beforeEach(() => {
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 'Bearer live', token: 'live', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'getPullRequests').and.resolveTo([{ number: 7, title: 'Feature', created_at: ago(3), user: { login: 'sam' }, html_url: 'https://github.com/o/r/pull/7' }]);
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map([[7, { number: 7, mergeable: 'CONFLICTING', baseRefName: 'main', reviewRequests: { totalCount: 0 }, latestReviews: { nodes: [] } }]]));
    spyOn(githubClient, 'getDoraEvents').and.resolveTo({ pull_requests: [{ title: 'x', created_at: ago(3), merged_at: ago(2) }] });
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    search = spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => {
      const issues = /Flagged/.test(jql) ? [] : [ticket('SCRUM-1', { duedate: ago(5).slice(0, 10) }), ticket('SCRUM-2', { status: { name: 'Blocked', statusCategory: { key: 'indeterminate' } } }), ticket('SCRUM-3')];
      return { issues, total: issues.length, isLast: true };
    });
  });

  const synthesize = async (delivery) => {
    const record = spyOn(databaseService, 'recordAuditRun').and.callFake(async (run, items) => ({ auditRun: { id: 1, ...run }, actionItems: items }));
    spyOn(databaseService, 'getActionItemsByIds').and.resolveTo([]);
    await synthesizeAuditAndActionItemsActivity({ triggeredBy: 'TEST', harvestResults: { delivery } });
    return record.calls.mostRecent().args;
  };

  it('turns the live answers into findings that name the real blocker', async () => {
    const [run, items, options] = await synthesize(await harvestDoraAndDeliveryActivity({}));
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(Object.keys(byId).sort()).toEqual(['act_jira_SCRUM-1', 'act_jira_SCRUM-2', 'act_pr_7']);
    expect(byId.act_pr_7.description).toContain('It has merge conflicts and has no reviewer.');
    expect(byId.act_pr_7.suggestedAction).toBe('Resolve the conflicts with main. Assign a reviewer.');
    expect(byId['act_jira_SCRUM-1'].title).toBe('Overdue Jira Ticket SCRUM-1: SCRUM-1');
    expect(byId['act_jira_SCRUM-2'].description).toBe('Blocked: its status is "Blocked".');
    expect(run.healthScore).toBe(80); // 10 for the PR, 5 for each ticket
    expect(run.doraSummary).toEqual(jasmine.objectContaining({ measured: true, deploymentFrequency: 0.23, leadTimeHours: 24, mttrHours: null, tier: null }));
    expect(options.closeUnfoundPrefixes).toEqual(['act_pr_', 'act_jira_']);
  });

  it('closes no Jira finding when Jira is not connected or was only partly read', async () => {
    jiraClient.isReadable.and.resolveTo(false);
    let res = await harvestDoraAndDeliveryActivity({});
    expect(res.jiraMeasured).toBeFalse();
    expect(search).not.toHaveBeenCalled();
    expect(closablePrefixes({ delivery: res })).toEqual(['act_pr_']);

    jiraClient.isReadable.and.resolveTo(true);
    search.and.callFake(async (jql) => ({ issues: /duedate/.test(jql) ? [ticket('SCRUM-9', { duedate: ago(5).slice(0, 10) })] : [], total: 0, isLast: /ORDER BY/.test(jql) ? false : true }));
    res = await harvestDoraAndDeliveryActivity({});
    expect(res.lateTickets.map((t) => t.key)).toEqual(['SCRUM-9']);
    expect(closablePrefixes({ delivery: res })).toEqual(['act_pr_']);
  });

  it('closes no Jira finding when Jira does not say that the list is complete', async () => {
    search.and.resolveTo({ issues: [], total: 0, isLast: null });
    const res = await harvestDoraAndDeliveryActivity({});
    expect(res.jiraMeasured).toBeTrue();
    expect(closablePrefixes({ delivery: res })).toEqual(['act_pr_']);
  });

  it('gives up on a slow DORA or Jira read instead of the whole audit', async () => {
    const never = new Promise(() => {});
    githubClient.getDoraEvents.and.returnValue(never);
    search.and.returnValue(never);
    jasmine.clock().install();
    try {
      const harvest = harvestDoraAndDeliveryActivity({});
      while (!githubClient.getDoraEvents.calls.any()) await new Promise((resolve) => { setImmediate(resolve); });
      jasmine.clock().tick(25001);
      const res = await harvest;
      expect(res.openPrsCount).toBe(1);
      expect(res.doraSummary.measured).toBeFalse();
      expect(res.jiraMeasured).toBeFalse();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('treats a site without the Flagged field as unflagged, but a failed flag query as unknown', async () => {
    const failWith = (status) => search.and.callFake(async (jql) => {
      if (/Flagged/.test(jql)) throw Object.assign(new Error('flag query'), { response: { status } });
      return { issues: [], total: 0 };
    });
    failWith(400);
    expect((await harvestDoraAndDeliveryActivity({})).jiraComplete).toBeTrue();
    failWith(503);
    expect((await harvestDoraAndDeliveryActivity({})).jiraComplete).toBeFalse();
  });

  it('still reports open PRs when their state or the DORA data cannot be read', async () => {
    githubClient.getOpenPrStates.and.rejectWith(new Error('403'));
    githubClient.getDoraEvents.and.rejectWith(new Error('502'));
    const res = await harvestDoraAndDeliveryActivity({});
    expect(res.openPrsCount).toBe(1);
    expect(res.doraSummary).toEqual(jasmine.objectContaining({ measured: false, deploymentFrequency: null }));
    const [, items] = await synthesize(res);
    expect(items.find((i) => i.id === 'act_pr_7').suggestedAction).toContain('check what blocks it');
  });
});

describe('Audit reads 1-on-1s from the calendar', () => {
  const me = { id: 'mem_me', displayName: 'Me', email: 'me@x.io' };
  const sam = { id: 'mem_sam', displayName: 'Sam', email: 'sam@x.io' };
  const pair = (email, days) => ({ start: { dateTime: ago(days) }, attendees: [{ email: me.email, self: true }, { email }] });
  let events;

  beforeEach(() => {
    spyOn(databaseService, 'getTeamMembers').and.resolveTo([me, sam]);
    spyOn(identityService, 'getOwnerMember').and.resolveTo(me);
    spyOn(googleCalendarClient, 'resolveCredentials').and.resolveTo({ apiKey: 'k' });
    events = spyOn(googleCalendarClient, 'getEvents').and.resolveTo([pair(sam.email, 20)]);
  });

  it('judges team members, never the owner', async () => {
    const res = await harvestPeopleAndCadenceActivity({});
    expect(res.measuredMembers).toBe(1);
    expect(res.overdue1on1s).toEqual([jasmine.objectContaining({ memberId: 'mem_sam', daysSinceLast1on1: 20 })]);
  });

  it('does not judge a member who has no 1-on-1 with the owner', async () => {
    const contributor = { id: 'mem_out', displayName: 'Outside contributor', email: 'out@else.io' };
    databaseService.getTeamMembers.and.resolveTo([me, sam, contributor]);
    const res = await harvestPeopleAndCadenceActivity({});
    expect(res.measuredMembers).toBe(1);
    expect(res.overdue1on1s.map((o) => o.memberId)).toEqual(['mem_sam']);
  });

  it('says how long ago the last 1-on-1 was', async () => {
    events.and.resolveTo([pair(sam.email, 60)]);
    const record = spyOn(databaseService, 'recordAuditRun').and.callFake(async (run, items) => ({ auditRun: { id: 1, ...run }, actionItems: items }));
    spyOn(databaseService, 'getActionItemsByIds').and.resolveTo([]);
    await synthesizeAuditAndActionItemsActivity({ triggeredBy: 'TEST', harvestResults: { people: await harvestPeopleAndCadenceActivity({}) } });
    expect(record.calls.mostRecent().args[1][0].description).toContain('Last 1-on-1 was 60 days ago');
  });

  it('measures nothing from a failed or empty calendar', async () => {
    events.and.rejectWith(new Error('401'));
    expect((await harvestPeopleAndCadenceActivity({})).measured).toBeFalse();
    events.and.resolveTo([]);
    expect((await harvestPeopleAndCadenceActivity({})).measured).toBeFalse();
  });
});
