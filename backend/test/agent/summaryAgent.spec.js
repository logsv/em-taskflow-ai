import { z } from 'zod/v4';
import {
  SummarySchema,
  composeFinalAnswer,
  preservedSections,
  renderSummary,
  setSummaryAgentLlmForTests,
  COMPOSED_PATHS,
} from '../../src/agent/summaryAgent.js';

const DRAFT = [
  '> 🕒 From the cached live result of 2026-11-20 09:00 UTC (redis_cache).',
  '### 📊 DORA Performance Scorecard',
  'Lead time 19.4 hours, change failure rate 4.2%. PR [#142 Retry budget](https://github.com/acme/web/pull/142) is open.',
  '',
  '#### Not included: these sources returned no usable data',
  '- **okr** (evaluate_okr_progress): SUCCESS (no data)',
  '',
  'Check the integration in Admin, Settings, then ask again. Nothing above was estimated to fill the gap.',
].join('\n');

const EVIDENCE = [{ domain: 'dora', tool: 'calculate_dora_metrics', data: { lead_time_hours: 19.4, change_failure_rate_pct: 4.2 } }];

const GOOD = {
  headline: 'Delivery is healthy',
  answer: 'Lead time is 19.4 hours and the change failure rate is 4.2%, both in the HIGH tier.',
  key_findings: ['PR [#142 Retry budget](https://github.com/acme/web/pull/142) is still open.'],
  risks: [],
  decisions_needed: [],
  next_steps: ['Review PR #142.'],
};

const decisionFor = (selectedPath = 'capability-pipeline') => ({ selectedPath, reasons: [], verification: { grounded: true } });

describe('summaryAgent', () => {
  it('composes one answer for tool-backed paths and keeps links, notices and the "Not included" block', async () => {
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: GOOD, attempts: 1 });
    const decision = decisionFor();
    const answer = await composeFinalAnswer({ query: 'How is delivery?', draft: DRAFT, evidence: EVIDENCE, decision, llm });

    expect(llm).toHaveBeenCalledTimes(1);
    const call = llm.calls.mostRecent().args[0];
    expect(call.task).toBe('compose');
    expect(call.messages[1].content).toContain('How is delivery?');
    expect(call.messages[1].content).toContain('"lead_time_hours":19.4');

    expect(answer).toContain('### Delivery is healthy');
    expect(answer).toContain('[#142 Retry budget](https://github.com/acme/web/pull/142)');
    expect(answer).toContain('> 🕒 From the cached live result of 2026-11-20 09:00 UTC');
    expect(answer).toContain('#### Not included');
    expect(answer).toContain('**okr**');
    expect(answer).not.toContain('**Risks**');
    expect(decision.summaryAgent).toEqual(jasmine.objectContaining({ composed: true, reason: 'ok' }));
  });

  it('returns the draft when the model writes a figure the evidence does not contain', async () => {
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: 'Lead time is 12.5 hours.' }, attempts: 1 });
    const decision = decisionFor();
    const answer = await composeFinalAnswer({ query: 'How is delivery?', draft: DRAFT, evidence: EVIDENCE, decision, llm });
    expect(answer).toBe(DRAFT);
    expect(decision.summaryAgent).toEqual(jasmine.objectContaining({ composed: false, reason: 'unsupported_figures', unsupported: ['12.5'] }));
    expect(decision.reasons).toContain('summary_agent_unsupported_figures:1');
  });

  it('gives the user notes to the model apart from the evidence, and accepts their dates', async () => {
    const notes = '[System Memory: Long-term]\n- (2026-12-01, decision, team platform) The platform team moves to weekly releases from February.';
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: 'You noted on 2026-12-01 that the platform team moves to weekly releases from February.' }, attempts: 1 });
    const decision = decisionFor();
    const answer = await composeFinalAnswer({ query: 'When does platform release weekly?', draft: DRAFT, evidence: EVIDENCE, notes, decision, llm });

    const prompt = llm.calls.mostRecent().args[0].messages[1].content;
    expect(prompt).toContain('USER NOTES (from earlier conversations; not evidence):\n[System Memory: Long-term]');
    expect(prompt.indexOf('EVIDENCE')).toBeLessThan(prompt.indexOf('USER NOTES'));
    expect(answer).toContain('You noted on 2026-12-01');
    expect(decision.summaryAgent.composed).toBeTrue();

    await composeFinalAnswer({ query: 'q', draft: DRAFT, evidence: EVIDENCE, decision: decisionFor(), llm });
    expect(llm.calls.mostRecent().args[0].messages[1].content).not.toContain('USER NOTES');
  });

  it('returns the draft when the model is unavailable', async () => {
    const llm = jasmine.createSpy('llm').and.rejectWith(Object.assign(new Error('down'), { code: 'LLM_UNAVAILABLE' }));
    const decision = decisionFor();
    expect(await composeFinalAnswer({ query: 'q', draft: DRAFT, evidence: EVIDENCE, decision, llm })).toBe(DRAFT);
    expect(decision.summaryAgent.reason).toBe('llm_unavailable');
  });

  it('leaves fast-path, abstained and connect answers alone without calling the model', async () => {
    const llm = jasmine.createSpy('llm');
    for (const path of ['direct-llm-fastpath', 'auth-required', 'clarification', 'rag+llm', 'capability-pipeline-abstained']) {
      const decision = decisionFor(path);
      expect(await composeFinalAnswer({ query: 'q', draft: 'as is', decision, llm })).toBe('as is');
      expect(decision.summaryAgent.reason).toBe('path_not_composed');
    }
    const ungrounded = { ...decisionFor(), verification: { grounded: false } };
    expect(await composeFinalAnswer({ query: 'q', draft: 'nothing found', decision: ungrounded, llm })).toBe('nothing found');
    expect(ungrounded.summaryAgent.reason).toBe('no_grounded_evidence');
    expect(llm).not.toHaveBeenCalled();
    expect([...COMPOSED_PATHS].sort()).toEqual(['capability-pipeline', 'integration-supervisor']);
  });

  it('never calls a real model in specs unless one is injected', async () => {
    setSummaryAgentLlmForTests(null);
    const decision = decisionFor();
    expect(await composeFinalAnswer({ query: 'q', draft: DRAFT, evidence: EVIDENCE, decision })).toBe(DRAFT);
    expect(decision.summaryAgent.reason).toBe('disabled_in_tests');
  });

  it('finds the sections a reader must keep', () => {
    const kept = preservedSections(DRAFT);
    expect(kept.notices).toEqual(['> 🕒 From the cached live result of 2026-11-20 09:00 UTC (redis_cache).']);
    expect(kept.notIncluded).toContain('#### Not included');
    expect(preservedSections('### Plain answer').notIncluded).toBeNull();
  });

  it('uses a schema the LLM gateway can send as JSON schema (zod v4)', () => {
    const json = z.toJSONSchema(SummarySchema);
    expect(json.type).toBe('object');
    expect(Object.keys(json.properties)).toEqual(jasmine.arrayContaining(['headline', 'answer', 'key_findings', 'next_steps']));
  });

  it('renders only the lists that have items', () => {
    const md = renderSummary({ headline: 'H', answer: 'A', key_findings: [], risks: ['R1'], decisions_needed: [], next_steps: [] }, { notices: [], notIncluded: null });
    expect(md).toBe('### H\n\nA\n\n**Risks**\n- R1');
  });
});
