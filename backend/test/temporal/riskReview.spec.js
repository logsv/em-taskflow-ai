import databaseService from '../../src/db/postgres.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { slackClient } from '../../src/integrations/clients/SlackClient.js';
import { checkRiskActivity, proposeNudgeActivity, saveRiskDecisionActivity, trackRisksActivity } from '../../src/temporal/riskActivities.js';
import { readRecord } from '../../src/services/riskRecords.js';
import { mapRiskRow } from '../../src/db/rowMappers.js';

const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();

describe('Risk review', () => {
  let rows;
  let prs;
  let tickets;
  const delivery = (over = {}) => ({
    measured: true, jiraMeasured: true, readAt: ago(0), blockedTickets: [],
    openPrs: [{ id: '#7', title: 'Feature', author: 'sam', waitHours: 72, isStalled: true, url: 'https://g/7', blockers: [] }], ...over,
  });
  const ticket = (key, status) => ({ key, fields: { summary: key, status: { name: status, statusCategory: { key: 'indeterminate' } }, created: ago(1) } });

  /** The table in memory: the SQL itself is covered by test/db/risks.integration.spec.js. */
  beforeEach(() => {
    rows = [];
    prs = { 7: { number: 7, title: 'Feature', state: 'open', created_at: ago(72), user: { login: 'sam' }, html_url: 'https://g/7' } };
    tickets = [];
    const open = () => rows.filter((r) => !r.clearedAt);
    spyOn(databaseService, 'saveFoundRisk').and.callFake(async (risk) => {
      let row = open().find((r) => r.riskKey === risk.riskKey);
      if (!row) rows.push(row = { ...mapRiskRow({ id: rows.length + 1 }), figures: {} });
      return Object.assign(row, risk, { outcome: 'STILL_OPEN' });
    });
    spyOn(databaseService, 'listOpenRisks').and.callFake(async () => open());
    spyOn(databaseService, 'getRisk').and.callFake(async (id) => rows.find((r) => r.id === id));
    spyOn(databaseService, 'setRiskOutcome').and.callFake(async (id, outcome) => Object.assign(rows.find((r) => r.id === id), { outcome, ...(outcome === 'CLEARED' ? { clearedAt: ago(0) } : {}) }));
    spyOn(databaseService, 'saveRiskProposal').and.callFake(async (id, p) => Object.assign(rows.find((r) => r.id === id), p));
    spyOn(databaseService, 'saveRiskDecision').and.callFake(async (id, d) => Object.assign(rows.find((r) => r.id === id), d));
    spyOn(githubClient, 'getIssue').and.callFake(async (n) => prs[n]);
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map());
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    spyOn(jiraClient, 'getActiveSprints').and.resolveTo({ source: 'agile', sprints: [] });
    spyOn(jiraClient, 'searchOpenIssues').and.callFake(async () => ({ issues: tickets, flaggedKeys: new Set(), flagsRead: true, siteUrl: 'https://j' }));
    spyOn(slackClient, 'getCredentials').and.returnValue({ defaultChannel: '#team' });
  });

  it('keeps one risk for the same problem in two runs, and proposes it once', async () => {
    const first = await trackRisksActivity({ auditRunId: 1, delivery: delivery() });
    expect(first).toEqual({ found: 1, unread: [], cleared: 0, notChecked: 0, waiting: 0, toReview: [1] });
    const nudge = await proposeNudgeActivity({ riskId: 1 });
    expect(nudge).toEqual({ workflowId: 'risk-nudge-1', channel: '#team', message: jasmine.stringContaining('<https://g/7|#7> Feature') });
    expect((await trackRisksActivity({ auditRunId: 2, delivery: delivery() })).toReview).toEqual([]);
    expect(rows.length).toBe(1);
  });

  it('marks a risk cleared only after reading its record, and a returned problem is a new risk', async () => {
    await trackRisksActivity({ auditRunId: 1, delivery: delivery() });
    await saveRiskDecisionActivity({ riskId: 1, decision: 'APPROVED', decidedBy: 'EM', channel: '#team', message: 'Hi', postStatus: 'SUCCESS' });
    prs[7].state = 'closed';
    expect((await trackRisksActivity({ auditRunId: 2, delivery: delivery({ openPrs: [] }) })).cleared).toBe(1);
    expect(rows[0]).toEqual(jasmine.objectContaining({ outcome: 'CLEARED', decision: 'APPROVED', nudgeStatus: 'SENT', sentMessage: 'Hi' }));
    expect((await trackRisksActivity({ auditRunId: 3, delivery: delivery() })).toReview).toEqual([2]);
  });

  it('never clears a risk when its source or its record could not be read', async () => {
    await trackRisksActivity({ auditRunId: 1, delivery: delivery() });
    const down = await trackRisksActivity({ auditRunId: 2, delivery: { measured: false, jiraMeasured: false, readAt: ago(0), openPrs: [], blockedTickets: [] } });
    expect(down).toEqual(jasmine.objectContaining({ unread: ['stalled_pr', 'blocked_ticket'], cleared: 0, notChecked: 1, toReview: [] }));
    githubClient.getIssue.and.rejectWith(new Error('502'));
    expect(await checkRiskActivity({ riskId: 1 })).toBe('NOT_CHECKED');
    expect(await proposeNudgeActivity({ riskId: 1 })).toBeNull();
    expect(rows[0]).toEqual(jasmine.objectContaining({ outcome: 'NOT_CHECKED', clearedAt: undefined, workflowId: undefined }));
  });

  it('reports the sprint as unread when several boards could be meant', async () => {
    jiraClient.getActiveSprints.and.resolveTo({ source: 'agile', sprints: [], boards: ['A', 'B'] });
    expect((await trackRisksActivity({ auditRunId: 1, delivery: delivery() })).unread).toEqual(['sprint_at_risk']);
  });

  it('makes no proposal when the problem is gone by then', async () => {
    await trackRisksActivity({ auditRunId: 1, delivery: delivery() });
    Object.assign(prs[7], { state: 'closed', pull_request: { merged_at: ago(0) } });
    expect(await proposeNudgeActivity({ riskId: 1 })).toBeNull();
    expect(rows[0].outcome).toBe('CLEARED');
  });

  it('leaves the rest for the next run when many risks are new', async () => {
    const openPrs = Array.from({ length: 7 }, (_, i) => ({ ...delivery().openPrs[0], id: `#${i}`, url: `https://g/${i}` }));
    const run = await trackRisksActivity({ auditRunId: 1, delivery: delivery({ openPrs }) });
    expect(run).toEqual(jasmine.objectContaining({ found: 7, waiting: 2, toReview: [1, 2, 3, 4, 5] }));
  });

  it('never says a nudge was sent when Slack did not confirm it', async () => {
    await trackRisksActivity({ auditRunId: 1, delivery: delivery() });
    for (const [postStatus, nudgeStatus] of [['SIMULATED', 'NOT_SENT'], ['FAILED', 'NOT_SENT'], ['ERROR', 'UNKNOWN'], ['UNKNOWN', 'UNKNOWN'], [undefined, 'NOT_SENT']]) {
      await saveRiskDecisionActivity({ riskId: 1, decision: 'APPROVED', message: 'Hi', postStatus });
      expect(rows[0]).withContext(postStatus).toEqual(jasmine.objectContaining({ nudgeStatus, sentMessage: null }));
    }
  });

  it('clears a ticket only when Jira shows it as done, not when it is no longer visible', async () => {
    const search = spyOn(jiraClient, 'searchJql').and.resolveTo({ issues: [] });
    await expectAsync(readRecord('ENG-9')).toBeRejectedWithError(/does not show ENG-9/);
    const done = ticket('ENG-9', 'Done');
    done.fields.status.statusCategory.key = 'done';
    search.and.resolveTo({ issues: [done] });
    expect(await readRecord('ENG-9')).toEqual({ risk: null, record: jasmine.objectContaining({ facts: { title: 'ENG-9', state: 'done' } }) });
  });

  it('reads a ticket with the tickets that block it, and a sprint with its problem tickets', async () => {
    const blocked = ticket('ENG-1', 'Blocked');
    blocked.fields.issuelinks = [{ type: { inward: 'is blocked by' }, inwardIssue: { key: 'ENG-2', fields: { status: { statusCategory: { key: 'new' } } } } }];
    tickets = [blocked];
    const { risk, record } = await readRecord('ENG-1');
    expect(risk.rule).toBe('blocked_ticket');
    expect(record.links).toEqual(['ENG-2']);
    jiraClient.getActiveSprints.and.resolveTo({ sprints: [{ id: 3, name: 'S3', start_date: ago(20), end_date: ago(-4), issues: [blocked], more: false }] });
    const sprint = await readRecord('sprint 3');
    expect(sprint.risk.figures.time_used_pct).toBe(83);
    expect(sprint.record.links).toEqual(['ENG-1']);
    expect((await readRecord('sprint 4')).risk).toBeNull(); // it ended
  });
});
