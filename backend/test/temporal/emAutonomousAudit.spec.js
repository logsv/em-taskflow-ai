import axios from 'axios';
import databaseService from '../../src/db/postgres.js';
import { seedAllTestData } from '../fixtures/seedTestData.js';
import {
  harvestDoraAndDeliveryActivity,
  harvestPeopleAndCadenceActivity,
  harvestSprintAndOkrActivity,
  harvestSopAndGovernanceActivity,
  synthesizeAuditAndActionItemsActivity,
  dispatchSlackAuditNotificationActivity,
  closablePrefixes,
} from '../../src/temporal/activities.js';
import {
  sendAuditOverviewMessage,
  sendAuditSubsectionThread,
  sendActionItemNudge,
  getAvailableSlackChannels,
} from '../../src/mcp/slack.js';
import { startEmAutonomousAuditWorkflow } from '../../src/temporal/client.js';

describe('Autonomous EM Task & Health Audit Engine Specs', () => {
  let originalPost;
  let originalGet;
  let originalToken;

  beforeEach(() => {
    seedAllTestData(databaseService);
    originalPost = axios.post;
    originalGet = axios.get;
    originalToken = process.env.SLACK_BOT_TOKEN;
    delete process.env.SLACK_BOT_TOKEN;
  });

  afterEach(() => {
    axios.post = originalPost;
    axios.get = originalGet;
    if (originalToken !== undefined) {
      process.env.SLACK_BOT_TOKEN = originalToken;
    } else {
      delete process.env.SLACK_BOT_TOKEN;
    }
  });

  describe('1. Harvest Activities', () => {
    it('harvestDoraAndDeliveryActivity reads no snapshot: without live GitHub there are no PRs and nothing is measured', async () => {
      const issues = spyOn(databaseService, 'getGithubIssues').and.resolveTo([{ number: 1, html_url: 'https://github.com/a/b/pull/1' }]);
      const dora = spyOn(databaseService, 'getDoraSnapshots').and.resolveTo([{ lead_time_hours: 20 }]);
      const res = await harvestDoraAndDeliveryActivity({});
      expect(res.source).toBe('dora_and_delivery');
      // Not read is not zero: nothing is reported when GitHub did not answer.
      expect(res.measured).toBe(false);
      expect(res.openPrsCount).toBeNull();
      expect(res.stalledPrsCount).toBeNull();
      expect(res.avgPrReviewWaitHours).toBeNull();
      expect(res.doraSummary.measured).toBe(false);
      expect(res.doraSummary.leadTimeHours).toBeNull();
      expect(res.blockedTickets).toEqual([]);
      expect(issues).not.toHaveBeenCalled();
      expect(dora).not.toHaveBeenCalled();
    });

    it('harvestPeopleAndCadenceActivity should inspect 1-on-1 cadences and identify gaps', async () => {
      const res = await harvestPeopleAndCadenceActivity({});
      expect(res.source).toBe('people_and_cadence');
      expect(res.cadenceHealth).toBeDefined();
      expect(Array.isArray(res.overdue1on1s)).toBe(true);
      expect(res.totalTeamMembers).toBeGreaterThanOrEqual(1);
    });

    it('harvestSprintAndOkrActivity reads no snapshot and reports sprint and OKR figures as not measured', async () => {
      const sprints = spyOn(databaseService, 'getSprintAnalytics').and.resolveTo([{ total_points: 40, completed_points: 30 }]);
      const okrs = spyOn(databaseService, 'getOkrRecords').and.resolveTo([{ status: 'AT_RISK' }]);
      const res = await harvestSprintAndOkrActivity({});
      expect(res.source).toBe('sprint_and_okr');
      expect(res.measured).toBe(false);
      expect(res.totalPoints).toBeNull();
      expect(res.sprintPacingPct).toBeNull();
      expect(res.totalOkrs).toBeNull();
      expect(res.atRiskOkrs).toEqual([]);
      expect(sprints).not.toHaveBeenCalled();
      expect(okrs).not.toHaveBeenCalled();
    });

    it('harvestPeopleAndCadenceActivity reports n/a (null), not 100%, when no 1-on-1 is recorded', async () => {
      spyOn(databaseService, 'getTeamMembers').and.resolveTo([{ id: 1, displayName: 'A', last1on1Date: null }]);
      const res = await harvestPeopleAndCadenceActivity({});
      expect(res.measured).toBe(false);
      expect(res.cadenceHealth).toBeNull();
      expect(res.overdue1on1sCount).toBeNull();
      expect(res.totalTeamMembers).toBe(1);
    });

    it('harvestPeopleAndCadenceActivity computes cadence from measured members regardless of tenure', async () => {
      const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
      spyOn(databaseService, 'getTeamMembers').and.resolveTo([
        { id: 1, displayName: 'New hire', tenureMonths: 2, last1on1Date: daysAgo(30) },
        { id: 2, displayName: 'B', tenureMonths: null, last1on1Date: daysAgo(3) },
        { id: 3, displayName: 'C', last1on1Date: null },
      ]);
      const res = await harvestPeopleAndCadenceActivity({});
      expect(res.measuredMembers).toBe(2);
      expect(res.overdue1on1sCount).toBe(1);
      expect(res.overdue1on1s[0].name).toBe('New hire');
      expect(res.cadenceHealth).toBe('50%');
    });

    it('harvestSprintAndOkrActivity reports null sprint figures, not 0 SP / 100%, without a sprint snapshot', async () => {
      spyOn(databaseService, 'getSprintAnalytics').and.resolveTo([]);
      spyOn(databaseService, 'getOkrRecords').and.resolveTo([]);
      const res = await harvestSprintAndOkrActivity({});
      expect(res.measured).toBe(false);
      expect(res.totalPoints).toBeNull();
      expect(res.completedPoints).toBeNull();
      expect(res.sprintPacingPct).toBeNull();
      expect(res.wipViolations).toBeNull();
      expect(res.onTrackOkrs).toBeNull();
    });

    it('harvestSopAndGovernanceActivity should evaluate ADR compliance and return checklist', async () => {
      const res = await harvestSopAndGovernanceActivity({ stalledPrsCount: 1 });
      expect(res.source).toBe('sop_and_governance');
      expect(res.checks.find((c) => c.id === 'BASELINE-REVIEW-SLA').status).toBe('WARN');
      expect(res.complianceScore).toBe(0); // only the measured rule is scored
      expect(res.checks.filter((c) => c.status === 'NOT_CHECKED').length).toBe(3);

      const unknown = await harvestSopAndGovernanceActivity({});
      expect(unknown.complianceScore).toBeNull();
    });
  });

  describe('2. Synthesis, Deduplication & Database Persistence', () => {
    it('synthesizeAuditAndActionItemsActivity should compute weighted health score and persist action items', async () => {
      const harvestResults = {
        delivery: {
          measured: true,
          openPrs: [
            { id: '#42', title: 'Stalled feature branch', author: 'alex-dev', waitHours: 38.5, isStalled: true, url: 'https://github.com/company/repo/pull/42' },
          ],
          blockedTickets: [
            { key: 'ENG-108', summary: 'Temporal retry hardening', assignee: 'alex-dev', daysBlocked: 3 },
          ],
          doraSummary: { tier: 'Elite', deploymentFrequency: 2.4, mttrHours: 0.8 },
        },
        people: {
          measured: true,
          overdue1on1s: [
            { memberId: 'mem_sarah', name: 'Sarah Chen', email: 'sarah.chen@company.internal', daysSinceLast1on1: 16 },
          ],
          cadenceHealth: '85%',
        },
        sprintOkr: {
          measured: true,
          completedPoints: 38,
          totalPoints: 48,
          sprintPacingPct: 79,
          atRiskOkrs: [
            { id: 2, objective: 'DORA Velocity', keyResult: 'PR turnaround <12h' },
          ],
        },
        sop: {
          complianceScore: 90,
          activeViolations: [],
        },
      };

      const res = await synthesizeAuditAndActionItemsActivity({
        triggeredBy: 'ADMIN_MANUAL',
        harvestResults,
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.auditRun).toBeDefined();
      expect(res.auditRun.healthScore).toBeLessThanOrEqual(100);
      expect(res.auditRun.healthScore).toBeGreaterThanOrEqual(20);
      expect(Array.isArray(res.actionItems)).toBe(true);
      expect(res.actionItems.length).toBeGreaterThanOrEqual(3);

      // Verify severity assignment
      const criticalItem = res.actionItems.find((i) => i.severity === 'CRITICAL');
      expect(criticalItem).toBeDefined();
      expect(criticalItem.title).toContain('Stalled PR');

      // Verify persisted audit run in DB
      const latest = await databaseService.getLatestAuditRun();
      expect(latest).toBeDefined();
      expect(latest.healthScore).toBe(res.auditRun.healthScore);
    });

    it('lets an audit close earlier findings only for sources it read live (never blocked Jira tickets)', () => {
      expect(closablePrefixes({ delivery: { measured: true }, people: { measured: true }, sprintOkr: { measured: true } }))
        .toEqual(['act_pr_', 'act_1on1_', 'act_okr_']);
      expect(closablePrefixes({ delivery: { measured: false }, people: { measured: true } })).toEqual(['act_1on1_']);
      expect(closablePrefixes({})).toEqual([]);
    });

    it('asks the database to close stalled-PR findings that GitHub no longer reports', async () => {
      const record = spyOn(databaseService, 'recordAuditRun').and.resolveTo({ auditRun: { id: 77, healthScore: 100 }, actionItems: [], closedIds: ['act_pr_101'] });
      const res = await synthesizeAuditAndActionItemsActivity({
        triggeredBy: 'TEST',
        harvestResults: { delivery: { measured: true, openPrs: [] }, people: { measured: false }, sprintOkr: { measured: false }, sop: {} },
      });
      expect(record.calls.mostRecent().args[2]).toEqual({ closeUnfoundPrefixes: ['act_pr_'] });
      expect(res.closedIds).toEqual(['act_pr_101']);
    });

    it('stores no health score, and says so, when no area was measured (never a perfect 100 from no data)', async () => {
      const res = await synthesizeAuditAndActionItemsActivity({
        triggeredBy: 'ADMIN_MANUAL',
        harvestResults: {
          delivery: { measured: false, openPrs: [], blockedTickets: [], doraSummary: { measured: false, tier: null } },
          people: { measured: false, overdue1on1s: [], cadenceHealth: null },
          sprintOkr: { measured: false, atRiskOkrs: [] },
          sop: { complianceScore: null, activeViolations: [] },
        },
      });
      expect(res.auditRun.healthScore).toBeNull();
      expect(res.auditRun.summaryMarkdown).toContain('Not enough data to score');
      expect(res.auditRun.summaryMarkdown).not.toContain('/100');
      const latest = await databaseService.getLatestAuditRun();
      expect(latest.healthScore).toBeNull();
    });

    it('scores from a single measured area', async () => {
      const res = await synthesizeAuditAndActionItemsActivity({
        triggeredBy: 'ADMIN_MANUAL',
        harvestResults: {
          delivery: { measured: true, openPrs: [], blockedTickets: [], doraSummary: {} },
          people: { measured: false, overdue1on1s: [] },
          sprintOkr: { measured: false, atRiskOkrs: [] },
          sop: {},
        },
      });
      expect(res.auditRun.healthScore).toBe(100);
    });

    describe('open pull requests', () => {
      const harvest = (waitHours, extra = {}) => ({
        delivery: { measured: true, stalledPrsCount: 1, openPrs: [{ id: '#7', title: 'Feature', author: 'sam', waitHours, isStalled: true, url: 'https://github.com/o/r/pull/7' }], ...extra },
        people: { measured: false }, sprintOkr: { measured: false }, sop: { complianceScore: null },
      });
      let record;
      beforeEach(() => {
        record = spyOn(databaseService, 'recordAuditRun').and.callFake(async (run, items) => ({ auditRun: { id: 1, ...run }, actionItems: items }));
      });
      const run = async (h, existing = []) => {
        spyOn(databaseService, 'getActionItemsByIds').and.resolveTo(existing);
        await synthesizeAuditAndActionItemsActivity({ triggeredBy: 'TEST', harvestResults: h });
        return record.calls.mostRecent().args;
      };

      it('gives back the full 10 points of a dismissed critical PR', async () => {
        const [audit] = await run(harvest(50), [{ id: 'act_pr_7', status: 'DISMISSED' }]);
        expect(audit.healthScore).toBe(100);
      });

      it('gives back 5 points, not 10, for a dismissed warning PR', async () => {
        const h = harvest(30);
        h.delivery.openPrs.push({ id: '#8', title: 'Other', author: 'sam', waitHours: 50, isStalled: true, url: null });
        const [audit] = await run(h, [{ id: 'act_pr_7', status: 'DISMISSED' }]);
        expect(audit.healthScore).toBe(90);
      });

      it('states the PR age and does not claim a review is pending', async () => {
        const [, items] = await run(harvest(50));
        expect(items[0].description).toBe('PR has been open for 50 hours (target is under 24 hours).');
        expect(items[0].suggestedAction).not.toMatch(/ping|slack/i);
      });

      it('scores the review SLA from the delivery harvest, and leaves it unchecked without one', async () => {
        const [audit] = await run(harvest(50));
        expect(audit.sopSummary).toEqual({ complianceScore: 0, activeViolationsCount: 1 });
        await synthesizeAuditAndActionItemsActivity({ triggeredBy: 'TEST', harvestResults: harvest(50, { measured: false, stalledPrsCount: null }) });
        expect(record.calls.mostRecent().args[0].sopSummary.complianceScore).toBeNull();
      });
    });
  });

  describe('3. Slack Notification Architecture', () => {
    it('sendAuditOverviewMessage should format structured markdown with health score and action items', async () => {
      const auditRun = {
        healthScore: 88,
        doraSummary: { tier: 'Elite' },
        sprintOkrSummary: { sprintPacingPct: 82 },
        peopleSummary: { overdue1on1sCount: 1 },
        sopSummary: { complianceScore: 95 },
      };

      const topActions = [
        { title: 'Stalled PR #42 review', category: 'DELIVERY', severity: 'CRITICAL', assigneeName: 'alex-dev', suggestedAction: 'Ping reviewer' },
      ];

      const res = await sendAuditOverviewMessage({
        auditRun,
        topActions,
        channel: '#engineering-leadership',
      });

      expect(res.status).toBeDefined();
      expect(res.targetChannel).toBe('#engineering-leadership');
      expect(res.message).toContain('EM TaskFlow AI — Autonomous Engineering Health Audit');
      expect(res.message).toContain('88/100');
      expect(res.message).toContain('Stalled PR #42');
    });

    it('sendAuditSubsectionThread should dispatch 4 threaded subsection summaries', async () => {
      const auditRun = {
        deliverySummary: { openPrsCount: 4, stalledPrsCount: 1, avgPrReviewWaitHours: 14.2 },
        peopleSummary: { cadenceHealth: '90%', overdue1on1sCount: 0 },
        sprintOkrSummary: { completedPoints: 38, totalPoints: 48, sprintPacingPct: 79 },
        sopSummary: { complianceScore: 100 },
      };

      const results = await sendAuditSubsectionThread({
        threadTs: '1700000000.000100',
        auditRun,
        channel: '#engineering-leadership',
      });

      expect(Array.isArray(results)).toBe(true);
      expect(results.length).toBe(4);
      expect(results.some((r) => r.title.includes('Delivery'))).toBe(true);
      expect(results.some((r) => r.title.includes('People'))).toBe(true);
      expect(results.some((r) => r.title.includes('Sprint'))).toBe(true);
      expect(results.some((r) => r.title.includes('SOP'))).toBe(true);
    });

    it('dispatchSlackAuditNotificationActivity does not post a scheduled audit unless the owner opted in', async () => {
      delete process.env.AUDIT_SLACK_AUTO_POST;
      const res = await dispatchSlackAuditNotificationActivity({ auditRun: { id: 1 }, topActions: [], channel: '#test-channel' });
      expect(res.status).toBe('SKIPPED');
    });

    it('dispatchSlackAuditNotificationActivity should orchestrate Slack dispatch when asked', async () => {
      const res = await dispatchSlackAuditNotificationActivity({
        auditRun: { id: 1, healthScore: 92 },
        topActions: [],
        mode: 'threaded_subsections',
        channel: '#test-channel',
        notifySlack: true,
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.overview).toBeDefined();
    });

    it('sendActionItemNudge should format structured reminder for an individual action item', async () => {
      const actionItem = {
        title: 'Stalled PR #42 review',
        description: 'Waiting for review for 38 hours',
        category: 'DELIVERY',
        severity: 'CRITICAL',
        assigneeName: 'alex-dev',
        suggestedAction: 'Ping reviewer on Slack',
        externalReference: { url: 'https://github.com/company/repo/pull/42', id: '#42' },
      };

      const res = await sendActionItemNudge({
        actionItem,
        customNote: 'Please take a look before afternoon standup',
        channel: '#engineering-leadership',
        sender: 'Sarah Chen (EM)',
      });

      expect(res.status).toBeDefined();
      expect(res.message).toContain('EM Action Hub Nudge for @alex-dev');
      expect(res.message).toContain('Stalled PR #42 review');
      expect(res.message).toContain('Please take a look before afternoon standup');
    });

    it('getAvailableSlackChannels should return list of accessible Slack channels', async () => {
      const channels = await getAvailableSlackChannels();
      expect(Array.isArray(channels)).toBe(true);
      // No configured Slack bot in tests: no invented placeholder channels.
      expect(channels.some((c) => c.id === 'C_LEADERSHIP' || c.id === 'C_RETRO')).toBe(false);
    });
  });

  describe('4. Temporal Client', () => {
    it('startEmAutonomousAuditWorkflow should return null gracefully when Temporal is offline in tests', async () => {
      const res = await startEmAutonomousAuditWorkflow({ triggeredBy: 'API_TEST' });
      // In unit test environment without real Temporal server, returns null gracefully
      expect(res === null || res.status === 'RUNNING').toBe(true);
    });
  });

  afterAll(async () => {
    if (databaseService.pool) {
      await databaseService.pool.query('DELETE FROM em_action_items; DELETE FROM em_audit_runs;').catch(() => {});
    }
    databaseService.inMemoryActionItems = [];
    databaseService.inMemoryAuditRuns = [];
  });
});
