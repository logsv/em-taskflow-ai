import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';
import { HEALTH_HISTORY_KEY } from '../../src/cache/healthHistory.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';
import { checkBackendHealthActivity, closablePrefixes, harvestDoraAndDeliveryActivity, harvestPeopleAndCadenceActivity, harvestSprintAndOkrActivity, synthesizeAuditAndActionItemsActivity } from '../../src/temporal/activities.js';

const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();

describe('Audit reads live delivery data', () => {
  const ticket = (key, fields) => ({ key, fields: { summary: key, status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, created: ago(1), ...fields } });
  let search;

  beforeEach(() => {
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 'Bearer live', token: 'live', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'getPullRequests').and.resolveTo([{ number: 7, title: 'Feature', created_at: ago(3), user: { login: 'sam' }, html_url: 'https://github.com/o/r/pull/7' }]);
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map([[7, { number: 7, mergeable: 'CONFLICTING', baseRefName: 'main', reviewRequests: { totalCount: 0 }, latestReviews: { nodes: [] } }]]));
    spyOn(githubClient, 'getDoraEvents').and.resolveTo({ pull_requests: [{ title: 'x', created_at: ago(3), merged_at: ago(2) }] });
    spyOn(githubClient, 'getIncidents').and.resolveTo(null);
    spyOn(githubClient, 'getMergedPrReviews').and.resolveTo([]);
    spyOn(githubClient, 'getPullRequestDiffs').and.resolveTo([]);
    spyOn(jiraClient, 'getIncidents').and.resolveTo([]);
    spyOn(databaseService, 'getTeamMembers').and.resolveTo([{ githubUsername: 'Kim' }]);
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
    expect(run.doraSummary).toEqual(jasmine.objectContaining({ measured: true, deploymentFrequency: 0.23, leadTimeHours: 24, mttrHours: null, tier: 'LOW' })); // 0.23 deploys a week
    expect(options.closeUnfoundPrefixes).toEqual(['act_pr_', 'act_jira_']);
  });

  describe('with health checks in Redis', () => {
    let entries;
    beforeEach(() => {
      entries = new Map();
      setToolResultCacheClientForTests({ get: async (k) => entries.get(k) ?? null, set: async (k, v) => { entries.set(k, v); } });
    });
    afterEach(() => setToolResultCacheClientForTests(undefined));

    it('measures incidents from GitHub and Jira, availability, reviews and churn', async () => {
      entries.set(HEALTH_HISTORY_KEY, JSON.stringify({ days: { [ago(0).slice(0, 10)]: { up: 99, down: 1 } }, outages: [], lastAt: ago(0) }));
      githubClient.getIncidents.and.resolveTo([{ created_at: ago(3), closed_at: ago(1.5) }]);
      jiraClient.getIncidents.and.resolveTo([{ fields: { created: ago(9), resolutiondate: ago(8.5) } }, { fields: { created: ago(9) } }]);
      githubClient.getMergedPrReviews.and.resolveTo([{ createdAt: ago(2), mergedAt: ago(1), author: { login: 'sam' }, mergedBy: { login: 'kim' }, reviews: { nodes: [] } }]);
      githubClient.getPullRequestDiffs.and.resolveTo([
        { merged_at: ago(5), files: [{ filename: 'a.js', patch: '+first line\n+second line' }] },
        { merged_at: ago(2), files: [{ filename: 'a.js', patch: '-first line' }] },
      ]);
      const { doraSummary } = await harvestDoraAndDeliveryActivity({});
      expect(doraSummary).toEqual(jasmine.objectContaining({ mttrHours: 24, availabilityPct: 99, codeChurnPct: 50, prReviewHours: 24 }));
      expect(doraSummary.notes.pr_cycle_time).toBe('1 of 1 PRs had no review: time to merge is used.');
      expect(doraSummary.notes.availability_slo).toContain('1.7 hours checked');
    });

    it('records a failed health check only when the retry fails too', async () => {
      const answers = [{ ok: false }, { ok: true }, { ok: false }, { ok: false }];
      const fetchImpl = async () => answers.shift();
      expect((await checkBackendHealthActivity({ fetchImpl, retryMs: 0 })).up).toBeTrue();
      expect((await checkBackendHealthActivity({ fetchImpl, retryMs: 0 })).up).toBeFalse();
      const [day] = Object.values(JSON.parse(entries.get(HEALTH_HISTORY_KEY)).days);
      expect(day).toEqual({ up: 1, down: 1 });
    });
  });

  it('says which source failed, and keeps the other figures', async () => {
    jiraClient.getIncidents.and.rejectWith(new Error('502'));
    githubClient.getMergedPrReviews.and.rejectWith(new Error('502'));
    const { doraSummary } = await harvestDoraAndDeliveryActivity({});
    expect(doraSummary.leadTimeHours).toBe(24);
    expect(doraSummary.prReviewHours).toBeNull();
    expect(doraSummary.notes).toEqual(jasmine.objectContaining({ mttr: 'Incidents could not be read from Jira.', pr_cycle_time: 'GitHub reviews could not be read.' }));
  });

  it('uses the open sprint, else all issues, and never a partial list', async () => {
    const issue = (key) => ({ fields: { status: { statusCategory: { key } } } });
    const issues = [issue('done'), issue('new'), issue('indeterminate'), issue('new')];
    const jira = (byJql, isLast = true) => search.and.callFake(async (jql) => {
      const found = Object.entries(byJql).find(([part]) => jql.includes(part))?.[1] || [];
      return { issues: found, total: found.length, isLast };
    });
    jira({ openSprints: issues, created: issues });
    let res = await harvestSprintAndOkrActivity({});
    expect([res.sprintPacingPct, res.sprintDonePct]).toEqual([25, 25]);
    expect(res.sprintDoneNote).toContain('1 of 4 issues in the open sprint');
    expect(closablePrefixes({ sprintOkr: res })).toEqual([]);

    jira({ created: issues });
    res = await harvestSprintAndOkrActivity({});
    expect([res.sprintPacingPct, res.sprintDonePct]).toEqual([null, 25]); // never posted as sprint pacing
    expect(res.sprintDoneNote).toContain('not a sprint');

    jira({ openSprints: issues, created: issues }, null);
    res = await harvestSprintAndOkrActivity({});
    expect([res.sprintPacingPct, res.sprintDonePct]).toEqual([null, null]);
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

  it('says why no 1-on-1 could be judged', async () => {
    databaseService.getTeamMembers.and.resolveTo([me, { id: 'mem_x', displayName: 'X' }]);
    const res = await harvestPeopleAndCadenceActivity({});
    expect(res.overdue1on1sCount).toBeNull();
    expect(res.note).toContain('1 of 1 team member(s) have no email');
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
