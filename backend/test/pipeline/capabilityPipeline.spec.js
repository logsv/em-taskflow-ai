import { CAPABILITIES, CAPABILITY_DOMAINS, resolveDomains, listCapabilities } from '../../src/capabilities/registry.js';
import { detectTarget, isListQuery } from '../../src/capabilities/targets.js';
import { runCapabilityPipeline, executeCapabilities } from '../../src/pipeline/capabilityPipeline.js';
import { doraMetricsTool } from '../../src/agent/doraAgent.js';
import { deliveryBottlenecksTool } from '../../src/agent/deliveryAgent.js';
import { sbiFeedbackTool } from '../../src/agent/sbiAgent.js';
import { auditReportTool } from '../../src/agent/criticAgent.js';
import { sprintPlanTool } from '../../src/agent/sprintAgent.js';
import { getCounter, resetMetrics } from '../../src/core/metrics.js';

const decision = () => ({ toolsUsed: [], provenance: [], reasons: [] });

describe('Capability registry', () => {
  it('groups the 10 domain tools into 5 capabilities, each domain served once', () => {
    expect(CAPABILITIES.length).toBe(5);
    expect(CAPABILITY_DOMAINS.sort()).toEqual(['critic', 'delivery', 'dora', 'okr', 'people', 'retro', 'roadmap', 'sbi', 'sop', 'sprint']);
    expect(listCapabilities().every((c) => c.examples.length > 0 && c.tools.length === 2)).toBeTrue();
  });

  it('ignores integration and RAG domains (they are not capability tools)', () => {
    expect(resolveDomains(['github', 'rag', 'dora', 'dora']).map((r) => r.domain)).toEqual(['dora']);
  });

  it('derives the tool view from the query', () => {
    expect(detectTarget('which pull requests are stuck')).toBe('PRS');
    expect(detectTarget('how are we doing')).toBe('ALL');
    expect(isListQuery('list all blockers')).toBeTrue();
  });
});

describe('Capability pipeline', () => {
  beforeEach(() => resetMetrics());

  it('answers from tool summaries and lists a failed source instead of dropping it', async () => {
    spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'DORA: lead time 12h' }, provenance: [{ source: 'github', mode: 'live' }] });
    spyOn(deliveryBottlenecksTool, 'invoke').and.resolveTo({ status: 'FAILED', error: 'INTEGRATION_UNAUTHORIZED: Jira token rejected' });
    const d = decision();
    const res = await runCapabilityPipeline('how is delivery', { domains: ['dora', 'delivery'] }, d);
    expect(res.answer).toContain('DORA: lead time 12h');
    expect(res.answer).toContain('Not included');
    expect(res.answer).toContain('Jira token rejected');
    expect(d.selectedPath).toBe('capability-pipeline');
    expect(d.verification.complete).toBeFalse();
    expect(d.provenance[0]).toEqual(jasmine.objectContaining({ source: 'github', domain: 'dora' }));
    expect(getCounter('capability_pipeline_total', { outcome: 'partial' })).toBe(1);
  });

  it('abstains, naming what failed, when no tool produced data', async () => {
    spyOn(doraMetricsTool, 'invoke').and.rejectWith(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
    const d = decision();
    const res = await runCapabilityPipeline('dora metrics', { domains: ['dora'] }, d);
    expect(d.selectedPath).toBe('capability-pipeline-abstained');
    expect(res.answer).toContain('I could not get data for this request');
    expect(res.answer).toContain('DEPENDENCY_UNAVAILABLE');
    expect(res.answer).toContain('Nothing above was estimated');
  });

  it('times out a hung tool and reports it', async () => {
    spyOn(doraMetricsTool, 'invoke').and.returnValue(new Promise(() => {}));
    const runs = await executeCapabilities('dora', ['dora'], { toolTimeoutMs: 20 });
    expect(runs[0].status).toBe('FAILED');
    expect(runs[0].error).toContain('TOOL_TIMEOUT');
  });

  it('returns null for plans without capability domains', async () => {
    expect(await runCapabilityPipeline('my calendar', { domains: ['calendar'] }, decision())).toBeNull();
  });

  it('passes list mode and the detected target to the tool', async () => {
    const spy = spyOn(deliveryBottlenecksTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'ok' } });
    await executeCapabilities('list all blocked tickets', ['delivery']);
    expect(spy.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ mode: 'LIST_RAW', target: 'BLOCKERS', sources: ['github', 'jira'] }));
  });

  it('passes a detected target only to tools whose schema accepts it', async () => {
    const query = 'Evaluate overall engineering health: calculate team DORA metrics, check active delivery bottlenecks, and draft an SBI coaching feedback for the on-call lead';
    expect(detectTarget(query)).toBe('CHECKS');
    const tools = [doraMetricsTool, deliveryBottlenecksTool, sbiFeedbackTool, auditReportTool];
    const spies = tools.map((t) => spyOn(t, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'ok' } }));
    const runs = await executeCapabilities(query, ['dora', 'delivery', 'sbi', 'critic']);
    expect(runs.every((r) => r.status === 'SUCCESS')).toBeTrue();
    const args = spies.map((s) => s.calls.mostRecent().args[0]);
    tools.forEach((t, i) => expect(t.schema.safeParse(args[i]).success).withContext(t.name).toBeTrue());
    expect(args.slice(0, 3).every((a) => !('target' in a))).toBeTrue();
    expect(tools.slice(0, 3).map((t, i) => t.schema.parse(args[i]).target)).toEqual(['ALL', 'ALL', 'ALL']);
    expect(args[3].target).toBe('CHECKS');
  });
});

describe('Time window resolution (3.2)', () => {
  it('passes the window the owner named to tools that accept one', async () => {
    const dora = spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'DORA 7d' } });
    const d = decision();
    const res = await runCapabilityPipeline('What are our DORA metrics this week?', { domains: ['dora'] }, d);
    expect(dora.calls.mostRecent().args[0].time_window).toBe('7d');
    expect(d.timeWindow).toEqual({ requested: 'this week', days: 7, measured: '7d', exact: true });
    expect(res.answer).not.toContain('nearest window');
  });

  it('says so when the asked span is not measurable exactly (no silent default)', async () => {
    const dora = spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'DORA 90d' } });
    const res = await runCapabilityPipeline('deployment frequency over the last 6 months', { domains: ['dora'] }, decision());
    expect(dora.calls.mostRecent().args[0].time_window).toBe('90d');
    expect(res.answer).toContain('nearest window (90d)');
    expect(res.answer).toContain('DORA 90d');
  });

  it('leaves the tool default when no span is named', async () => {
    const dora = spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'ok' } });
    await executeCapabilities('What are our DORA metrics?', ['dora']);
    expect(dora.calls.mostRecent().args[0].time_window).toBeUndefined();
  });
});

describe('Document search failure', () => {
  it('says search is unavailable instead of "no matching documents"', async () => {
    const { default: service } = await import('../../src/services/agentService.js');
    const ragService = (await import('../../src/rag/index.js')).default;
    spyOn(ragService, 'baselineRetrieve').and.rejectWith(new Error('connect ECONNREFUSED 127.0.0.1:8000'));
    service.ragEnabled = true;
    const d = { reasons: [], ragMode: 'baseline' };
    const res = await service.runEnforcedPolicy('summarise the onboarding document', { domains: ['rag'], allow_rag: true, must_use_tools: false, confidence: 0.9 }, d, {});
    expect(d.selectedPath).toBe('rag-unavailable');
    expect(res.answer).toContain('Document search is unavailable');
    expect(res.answer).not.toContain('No matching document chunks');
  });
});

describe('Integration gate before tools run', () => {
  let sinon;
  let settingsService;
  let db;
  let savedEnv;

  beforeEach(async () => {
    sinon = (await import('sinon')).default;
    settingsService = (await import('../../src/services/settingsService.js')).default;
    const { stubOAuthStoreDb } = await import('../mocks/oauthStoreDb.js');
    savedEnv = { ...process.env };
    for (const k of ['GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_BASE_URL', 'GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET']) delete process.env[k];
    db = stubOAuthStoreDb(sinon);
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  it('skips the tools and asks to connect when no needed integration can be used', async () => {
    sinon.stub(settingsService, 'getCachedSettings').returns({ mcp: { github: { owner: 'acme', repo: 'web', oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } }, jira: {}, notion: {} } });
    const dora = spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'should not run' } });
    const { default: service } = await import('../../src/services/agentService.js');
    const d = { reasons: [], ragMode: 'baseline', toolsUsed: [], provenance: [] };
    const res = await service.runEnforcedPolicy('what are our DORA metrics', { domains: ['dora'], must_use_tools: true, allow_rag: false, confidence: 0.9 }, d, {});
    expect(dora).not.toHaveBeenCalled();
    expect(d.selectedPath).toBe('auth-required');
    expect(d.authRequired[0]).toEqual(jasmine.objectContaining({ provider: 'github', reason: 'disconnected', blocking: true }));
    expect(res.answer).toBe('I need GitHub to answer this.');
    expect(db.pending.get('github').return_to).toBe('chat');
  });

  it('adds what the user told us before to the connect prompt, and nothing when there is none', async () => {
    sinon.stub(settingsService, 'getCachedSettings').returns({ mcp: { github: { owner: 'acme', repo: 'web', oauth: { clientId: 'gh-id', clientSecret: 'gh-secret' } }, jira: {}, notion: {} } });
    spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'should not run' } });
    const { default: service } = await import('../../src/services/agentService.js');
    const notes = '**From your earlier notes** (what you told me before, not live data):\n- 2026-12-01: The platform team moves to weekly releases in March.';
    const d = { reasons: [], ragMode: 'baseline', toolsUsed: [], provenance: [] };
    const res = await service.runEnforcedPolicy('what are our DORA metrics', { domains: ['dora'], must_use_tools: true, allow_rag: false, confidence: 0.9 }, d, { rememberedNotes: notes });
    expect(res.answer).toBe(`I need GitHub to answer this.\n\n${notes}`);
    expect(d.reasons).toContain('remembered_notes_shown');

    const plain = { reasons: [], ragMode: 'baseline', toolsUsed: [], provenance: [] };
    const res2 = await service.runEnforcedPolicy('what are our DORA metrics', { domains: ['dora'], must_use_tools: true, allow_rag: false, confidence: 0.9 }, plain, { rememberedNotes: '  ' });
    expect(res2.answer).toBe('I need GitHub to answer this.');
    expect(plain.reasons).not.toContain('remembered_notes_shown');
  });

  it('still runs the tools when another needed integration is usable, and returns the connect prompt', async () => {
    sinon.stub(settingsService, 'getCachedSettings').returns({ mcp: { github: { token: 'ghp_static', owner: 'acme', repo: 'web' }, jira: { oauth: { clientId: 'jira-id' } }, notion: {} } });
    const delivery = spyOn(deliveryBottlenecksTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'Delivery: 2 PRs open' } });
    const { default: service } = await import('../../src/services/agentService.js');
    const d = { reasons: [], ragMode: 'baseline', toolsUsed: [], provenance: [] };
    const res = await service.runEnforcedPolicy('how is delivery', { domains: ['delivery'], must_use_tools: true, allow_rag: false, confidence: 0.9 }, d, {});
    expect(delivery).toHaveBeenCalled();
    expect(res.answer).toContain('Delivery: 2 PRs open');
    expect(d.authRequired).toEqual([jasmine.objectContaining({ provider: 'jira', reason: 'disconnected', blocking: true })]);
  });
});

describe('Integration gate: a domain without integrations still runs', () => {
  it('runs SBI even when GitHub and Jira are both unusable for the other domains', async () => {
    const sinon = (await import('sinon')).default;
    const settingsService = (await import('../../src/services/settingsService.js')).default;
    const { stubOAuthStoreDb } = await import('../mocks/oauthStoreDb.js');
    const savedEnv = { ...process.env };
    for (const k of ['GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_BASE_URL']) delete process.env[k];
    stubOAuthStoreDb(sinon);
    sinon.stub(settingsService, 'getCachedSettings').returns({ mcp: { github: {}, jira: {}, notion: {} } });
    try {
      const sbi = spyOn(sbiFeedbackTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'SBI card' } });
      spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'DORA unavailable' } });
      const { default: service } = await import('../../src/services/agentService.js');
      const d = { reasons: [], ragMode: 'baseline', toolsUsed: [], provenance: [] };
      const res = await service.runEnforcedPolicy('dora and sbi feedback', { domains: ['dora', 'sbi'], must_use_tools: true, allow_rag: false, confidence: 0.9 }, d, {});
      expect(sbi).toHaveBeenCalled();
      expect(d.selectedPath).not.toBe('auth-required');
      expect(res.answer).toContain('SBI card');
      expect(d.authRequired.map((r) => r.provider)).toEqual(['github']);
    } finally {
      sinon.restore();
      process.env = savedEnv;
    }
  });
});

// E2E 2026-12-08 (S7): a sprint plan with nothing measured was counted as a complete answer.
describe('Sprint run without capacity or velocity', () => {
  const sprintRun = (capacity) => ({
    status: 'SUCCESS',
    data: {
      summary: '### Sprint plan',
      data_gaps: ['team size unknown (add the team in Admin → Team or pass team capacity)', 'no candidate backlog (Jira not connected)'],
      capacity_metrics: { net_capacity_hours: null, rolling_avg_velocity_points: null, ...capacity },
    },
    provenance: [],
  });

  it('is listed under "Not included" with its data gaps, and the answer is not complete', async () => {
    spyOn(sprintPlanTool, 'invoke').and.resolveTo(sprintRun({}));
    spyOn(doraMetricsTool, 'invoke').and.resolveTo({ status: 'SUCCESS', data: { summary: 'DORA: lead time 12h' }, provenance: [] });
    const d = decision();
    const res = await runCapabilityPipeline('plan the sprint and show dora', { domains: ['sprint', 'dora'] }, d);
    expect(res.verification.complete).toBeFalse();
    expect(res.verification.usableDomains).toEqual(['dora']);
    expect(res.verification.failed).toEqual([jasmine.objectContaining({ domain: 'sprint', status: 'NO_DATA' })]);
    expect(res.answer).not.toContain('### Sprint plan');
    expect(res.answer).toContain('Not included');
    expect(res.answer).toContain('team size unknown');
  });

  it('counts as usable once velocity is measured', async () => {
    spyOn(sprintPlanTool, 'invoke').and.resolveTo(sprintRun({ rolling_avg_velocity_points: 21 }));
    const res = await runCapabilityPipeline('plan the sprint', { domains: ['sprint'] }, decision());
    expect(res.verification.complete).toBeTrue();
    expect(res.answer).toContain('### Sprint plan');
  });
});

describe('Answer note for data that was not live', () => {
  beforeEach(() => resetMetrics());

  it('says a figure came from a cached live result (up to 5 minutes old), not a stored snapshot', async () => {
    spyOn(doraMetricsTool, 'invoke').and.resolveTo({
      status: 'SUCCESS', staleDataWarning: true, data: { summary: 'DORA: lead time 12h' },
      provenance: [{ source: 'github', mode: 'snapshot', dataSource: 'redis_cache', asOf: '2026-12-11T10:00:00Z' }],
    });
    const res = await runCapabilityPipeline('how is delivery', { domains: ['dora'] }, decision());
    expect(res.answer).toContain('> Some figures are from a cached live result (up to 5 minutes old): dora.');
    expect(res.answer).not.toContain('stored snapshot');
    expect(res.answer).not.toContain('Not available right now');
  });

  it('names a source that had no data as not available right now', async () => {
    spyOn(doraMetricsTool, 'invoke').and.resolveTo({
      status: 'SUCCESS', staleDataWarning: true, data: { summary: 'DORA: not measured' },
      provenance: [{ source: 'github', mode: 'none', dataSource: 'none' }],
    });
    const res = await runCapabilityPipeline('how is delivery', { domains: ['dora'] }, decision());
    expect(res.answer).toContain('> Not available right now: dora.');
    expect(res.answer).not.toContain('cached live result');
  });

  it('adds no note when the fallback was local app data such as the roster', async () => {
    spyOn(sbiFeedbackTool, 'invoke').and.resolveTo({
      status: 'SUCCESS', staleDataWarning: true, data: { summary: 'SBI: 2 notes' },
      provenance: [{ source: 'roster', mode: 'snapshot', dataSource: 'postgres_team_members' }],
    });
    const res = await runCapabilityPipeline('feedback for alice', { domains: ['sbi'] }, decision());
    expect(res.answer).toContain('SBI: 2 notes');
    expect(res.answer).not.toContain('cached live result');
    expect(res.answer).not.toContain('Not available right now');
    expect(res.answer).not.toContain('stored snapshot');
  });
});
