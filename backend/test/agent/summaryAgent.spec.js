import { z } from 'zod/v4';
import { DEFAULT_CHAT_CONTEXT_TOKENS } from '../../src/llm/models.js';
import {
  SummarySchema,
  composeFinalAnswer,
  preservedSections,
  renderSummary,
  setSummaryAgentLlmForTests,
  COMPOSED_PATHS,
  buildComposePrompt,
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
  describe('questions with several topics', () => {
    const topic = (domain, text) => ({ domain, tool: domain, data: { summary: `${text} ${'detail '.repeat(3000)}`, rows: 'x'.repeat(9000) } });
    const topics = [topic('dora', 'DORA-START'), topic('delivery', 'DELIVERY-START'), topic('sbi', 'SBI-START')];

    it('fits every topic in the model window', () => {
      const prompt = buildComposePrompt({ query: 'q'.repeat(5000), draft: 'd', evidence: topics, topics, threadContext: 'c'.repeat(480) });
      ['DORA-START', 'DELIVERY-START', 'SBI-START'].forEach((t) => expect(prompt).toContain(t));
      // Room for the answer (1100 tokens) and the fixed instructions, whatever the window is.
      expect(prompt.length / 3).toBeLessThan(DEFAULT_CHAT_CONTEXT_TOKENS - 1396);
    });

    it('requires a finding for each topic and shows them all', async () => {
      const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: 'All good.', key_findings: [], next_steps: [], topics: { dora: 'Fast.', delivery: 'Calm.', sbi: 'Drafted.' } }, attempts: 1 });
      const answer = await composeFinalAnswer({ query: 'q', draft: 'd', evidence: topics, decision: decisionFor(), llm });
      expect(llm.calls.mostRecent().args[0].schema.safeParse(GOOD).success).toBeFalse();
      ['**DORA metrics:** Fast.', '**Delivery:** Calm.', '**SBI feedback:** Drafted.'].forEach((t) => expect(answer).toContain(t));
    });

    it('keeps the question to the user when one topic needs a person', async () => {
      const ask = { domain: 'sbi', tool: 'sbi', data: { status: 'NEEDS_ENGINEER', summary: 'Which engineer do you mean?' } };
      const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: 'Fine.', key_findings: [], next_steps: [] }, attempts: 1 });
      expect(await composeFinalAnswer({ query: 'q', draft: 'd', evidence: [topics[0], ask], decision: decisionFor(), llm })).toContain('Which engineer do you mean?');
      expect(await composeFinalAnswer({ query: 'q', draft: 'ask', evidence: [ask], decision: decisionFor(), llm })).toBe('ask');
      expect(llm).toHaveBeenCalledTimes(1);
    });

    it('shows a list of actions and owners as the tool wrote it', async () => {
      const actions = { domain: 'delivery', tool: 'delivery', data: { action_items: [{ owner: 'Ben' }], summary: '1. **Unblock ENG-4**\n   - Owner: Ben' } };
      const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: 'Fine.', key_findings: [], next_steps: [] }, attempts: 1 });
      const decision = decisionFor();
      expect(await composeFinalAnswer({ query: 'q', draft: 'actions', evidence: [actions], decision, llm })).toBe('actions');
      expect(decision.summaryAgent).toEqual({ composed: false, reason: 'action_items' });
      expect(llm).not.toHaveBeenCalled();
      expect(await composeFinalAnswer({ query: 'q', draft: 'd', evidence: [topics[0], actions], decision: decisionFor(), llm })).toContain(actions.data.summary);
    });
  });

  it('shows a request for the report as written, never as a verdict', async () => {
    const ask = { domain: 'critic', tool: 'audit_em_report', data: { status: 'NEEDS_INPUT', summary: 'I have no report text to review yet.' } };
    const llm = jasmine.createSpy('llm');
    const decision = decisionFor();
    expect(await composeFinalAnswer({ query: 'Audit our report', draft: ask.data.summary, evidence: [ask], decision, llm })).toBe(ask.data.summary);
    expect(llm).not.toHaveBeenCalled();
    expect(decision.summaryAgent.reason).toBe('asked_for_input');
  });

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

  it('drops the draft\'s unverified-figure warning once the composed answer no longer has those figures', async () => {
    const draft = `${DRAFT}\n\n> ⚠️ **Unverified figures:** 114 does not appear in the sources this answer was written from. Treat it as unconfirmed.`;
    const decision = { ...decisionFor('integration-supervisor'), verification: { figures: { checked: 3, unsupported: ['114'], supported: false } } };
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: GOOD, attempts: 1 });
    const answer = await composeFinalAnswer({ query: 'How is delivery?', draft, evidence: EVIDENCE, decision, llm });
    expect(answer).not.toContain('Unverified');
    expect(answer).toContain('> 🕒 From the cached live result');
    expect(decision.summaryAgent).toEqual(jasmine.objectContaining({ composed: true, reason: 'ok' }));
    expect(preservedSections(draft).notices.some((l) => l.includes('Unverified'))).toBeFalse();
  });

  it('returns the draft with its warning when the composed answer repeats a figure the draft check flagged', async () => {
    const draft = `${DRAFT.replace('is open.', 'is open. 114 issues are unverified.')}\n\n> ⚠️ **Unverified figures:** 114 does not appear in the sources this answer was written from. Treat it as unconfirmed.`;
    const decision = { ...decisionFor('integration-supervisor'), verification: { figures: { checked: 3, unsupported: ['114'], supported: false } } };
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: `${GOOD.answer} There are 114 open issues.` }, attempts: 1 });
    const answer = await composeFinalAnswer({ query: 'How is delivery?', draft, evidence: EVIDENCE, decision, llm });
    expect(answer).toBe(draft);
    expect(decision.summaryAgent).toEqual(jasmine.objectContaining({ composed: false, reason: 'unsupported_figures', unsupported: ['114'] }));
  });

  it('keeps a flagged figure when the evidence the summary agent sees does contain it', async () => {
    const draft = `${DRAFT}\n\n> ⚠️ **Unverified figures:** 114 does not appear in the sources this answer was written from. Treat it as unconfirmed.`;
    const decision = { ...decisionFor('integration-supervisor'), verification: { figures: { checked: 3, unsupported: ['114'], supported: false } } };
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...GOOD, answer: `${GOOD.answer} There are 114 open issues.` }, attempts: 1 });
    const evidence = [...EVIDENCE, { domain: 'github', tool: 'search_issues', data: { total_count: 114 } }];
    const answer = await composeFinalAnswer({ query: 'How is delivery?', draft, evidence, decision, llm });
    expect(answer).toContain('114 open issues');
    expect(answer).not.toContain('Unverified');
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
