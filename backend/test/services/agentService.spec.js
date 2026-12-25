import sinon from 'sinon';
import agentService, { LangGraphAgentService } from '../../src/services/agentService.js';
import { doraMetricsTool } from '../../src/agent/doraAgent.js';
import { deliveryBottlenecksTool } from '../../src/agent/deliveryAgent.js';
import { sbiFeedbackTool } from '../../src/agent/sbiAgent.js';

import db from '../../src/db/index.js';
import { setChatModel, resetChatModel } from '../../src/llm/index.js';

describe('Agent Service', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should export an instance of LangGraphAgentService', () => {
    expect(agentService).toBeDefined();
    expect(agentService.constructor.name).toBe('LangGraphAgentService');
  });

  it('counts an integration worker\'s handoff and read tool as that integration, not a domain', () => {
    const service = new LangGraphAgentService();
    for (const integration of ['jira', 'github', 'notion', 'calendar', 'slack']) {
      const policy = service.validatePolicy({ domains: [integration] }, [`transfer_to_${integration}_agent`, `${integration}_read`], true);
      expect(policy.violations).withContext(integration).toEqual([]);
      expect(policy.invokedDomains).withContext(integration).toEqual([integration]);
    }
  });

  it('rejects an integration answer when the worker was only handed off to and read nothing', () => {
    const service = new LangGraphAgentService();
    const handoffsOnly = ['transfer_to_github_agent', 'supervisor', 'github_agent', 'transfer_back_to_supervisor'];
    expect(service.validatePolicy({ domains: ['github'] }, handoffsOnly, true).violations).toContain('required_tool_call_missing');
    expect(service.validatePolicy({ domains: ['github'] }, [...handoffsOnly, 'github_read'], true).violations).toEqual([]);
  });

  describe('processQuery confirmation bypass', () => {
    let service;

    beforeEach(() => {
      service = new LangGraphAgentService();
      service.initialized = true;
      sandbox.stub(service, 'ensureLlmReadyForQuery').resolves();
    });

    it('should bypass confidence check and run original query if user confirms clarification', async () => {
      const historyMock = [
        { role: 'user', content: 'What is my schedule today?', metadata: { routingPlan: { domains: ['calendar'], confidence: 0.20 } } },
        { role: 'assistant', content: 'Should I proceed using: calendar?', strategy: 'clarification' }
      ];
      sandbox.stub(db, 'getThreadMessages').resolves(historyMock);

      const runPolicyStub = sandbox.stub(service, 'runEnforcedPolicy').resolves({ answer: 'Here is your schedule.', sources: [] });

      const result = await service.processQuery('yes', { threadId: 'th_123' });

      expect(result.answer).toContain('Here is your schedule.');
      expect(runPolicyStub.calledWith('What is my schedule today?')).toBe(true);
    });

    it('should execute single-domain direct dispatch for SBI coaching', async () => {
      const routingPlan = { domains: ['sbi'], must_use_tools: true, allow_rag: false, confidence: 0.95 };
      sandbox.stub(service, 'routeQueryPlan').resolves(routingPlan);
      sandbox.stub(sbiFeedbackTool, 'invoke').resolves({
        status: 'SUCCESS',
        name: 'format_sbi_feedback',
        data: {
          summary: '### 🎯 Situation-Behavior-Impact (SBI) Feedback: eng_alex',
        }
      });

      const result = await service.processQuery('Draft an SBI coaching feedback for an engineer unblocking code reviews', { threadId: 'th_sbi' });

      expect(result.answer).toBeDefined();
      expect(result.answer).toContain('Situation-Behavior-Impact');
      expect(result.meta.decision.selectedPath).toBe('capability-pipeline');
      expect(result.meta.decision.capabilities).toEqual(['people_coaching']);
    });

    it('should execute parallel multi-agent orchestrator for composite queries', async () => {
      const routingPlan = { domains: ['dora', 'delivery', 'sbi'], must_use_tools: true, allow_rag: false, confidence: 0.95 };
      sandbox.stub(service, 'routeQueryPlan').resolves(routingPlan);
      sandbox.stub(doraMetricsTool, 'invoke').resolves({
        status: 'SUCCESS',
        name: 'calculate_dora_metrics',
        data: { summary: '### 📊 DORA Metrics Scorecard: Elite Performance' }
      });
      sandbox.stub(deliveryBottlenecksTool, 'invoke').resolves({
        status: 'SUCCESS',
        name: 'analyze_delivery_bottlenecks',
        data: { summary: '### 🚀 Delivery Bottleneck Analysis: 0 Blockers' }
      });
      sandbox.stub(sbiFeedbackTool, 'invoke').resolves({
        status: 'SUCCESS',
        name: 'format_sbi_feedback',
        data: { summary: '### 🎯 Situation-Behavior-Impact Feedback' }
      });

      const result = await service.processQuery('Evaluate team health: calculate DORA metrics, check delivery bottlenecks, and draft an SBI feedback', { threadId: 'th_multi' });

      expect(result.answer).toBeDefined();
      expect(result.meta.decision.selectedPath).toBe('capability-pipeline');
      expect(result.meta.decision.capabilities).toEqual(['delivery_health', 'people_coaching']);
      expect(result.meta.decision.verification.complete).toBeTrue();
      expect(result.meta.decision.toolsUsed.length).toBeGreaterThanOrEqual(2);
    });

    it('writes one final answer with the summary agent from the tools\' drafts and data', async () => {
      const { setSummaryAgentLlmForTests } = await import('../../src/agent/summaryAgent.js');
      const llm = jasmine.createSpy('llm').and.resolveTo({
        value: { headline: 'Team health', answer: 'DORA is Elite and there are no delivery blockers.', key_findings: [], risks: [], decisions_needed: [], next_steps: [] },
        attempts: 1,
      });
      setSummaryAgentLlmForTests(llm);
      try {
        sandbox.stub(service, 'routeQueryPlan').resolves({ domains: ['dora', 'delivery'], must_use_tools: true, allow_rag: false, confidence: 0.95 });
        sandbox.stub(doraMetricsTool, 'invoke').resolves({ status: 'SUCCESS', data: { summary: '### 📊 DORA Metrics Scorecard: Elite Performance' } });
        sandbox.stub(deliveryBottlenecksTool, 'invoke').resolves({ status: 'SUCCESS', data: { summary: '### 🚀 Delivery Bottleneck Analysis: 0 Blockers' } });

        const result = await service.processQuery('How is team delivery health?', { threadId: 'th_summary', checkIntegrationAuth: false });

        expect(llm).toHaveBeenCalledTimes(1);
        expect(llm.calls.mostRecent().args[0].messages[1].content).toContain('Elite Performance');
        expect(result.answer).toContain('### Team health');
        expect(result.answer).not.toContain('Delivery Bottleneck Analysis');
        expect(result.meta.decision.summaryAgent).toEqual(jasmine.objectContaining({ composed: true }));
      } finally {
        setSummaryAgentLlmForTests(null);
      }
    });

    describe('uploaded documents come first when the plan has no better source', () => {
      const answer = { answer: 'Within 15 minutes [1].', sources: [{ pageContent: 'Acknowledge a page within 15 minutes.', metadata: { filename: 'h.md' } }] };
      const ask = async (question, routingPlan, found = answer) => {
        service.ragEnabled = true;
        sandbox.stub(service, 'routeQueryPlan').resolves({ confidence: 0.9, ...routingPlan });
        sandbox.stub(service, 'runLlmExecutor').resolves({ answer: 'From memory.', sources: [] });
        sandbox.stub(service, 'runRequiredDomainRecovery').resolves({ answer: 'From the SOP tool.', sources: [] });
        const search = sandbox.stub(service, 'tryRag').resolves(found);
        return { result: await service.processQuery(question, { threadId: 'th_docs', checkIntegrationAuth: false }), search };
      };

      it('for a question with no domain', async () => {
        const { result, search } = await ask('How fast must on-call acknowledge a page?', { domains: [], allow_rag: false, must_use_tools: false });
        expect(result.answer).toContain('Within 15 minutes [1].');
        expect(result.sources.length).toBe(1);
        expect(search.firstCall.args[2].minSimilarity).toBeGreaterThan(0.5);
      });

      it('before asking which tool to use when the router is unsure', async () => {
        const { result } = await ask('Can we release on a Friday?', { domains: [], confidence: 0.3, allow_rag: false, must_use_tools: false });
        expect(result.answer).toContain('Within 15 minutes [1].');
      });

      it('for a question about our procedures, without asking for Notion', async () => {
        const { result } = await ask('What does our handbook say about on-call?', { domains: ['sop'], allow_rag: true, must_use_tools: true });
        expect(result.answer).toContain('Within 15 minutes [1].');
      });

      it('but the model answers when nothing related is uploaded', async () => {
        const { result } = await ask('Write a poem', { domains: [], allow_rag: false, must_use_tools: false }, { answer: '', sources: [] });
        expect(result.answer).toContain('From memory.');
      });

      it('but not for an audit, or a question for another tool', async () => {
        const audit = await ask('Audit recent PRs against our SOP', { domains: ['sop'], allow_rag: true, must_use_tools: true });
        expect(audit.search.called).toBeFalse();
        sandbox.restore();
        const dora = await ask('What are our DORA metrics?', { domains: ['dora'], allow_rag: false, must_use_tools: true });
        expect(dora.search.called).toBeFalse();
      });
    });

    it('should return structured onboarding guidance for zero-hit RAG queries', async () => {
      const routingPlan = { domains: ['rag'], must_use_tools: false, allow_rag: true, confidence: 0.95 };
      sandbox.stub(service, 'routeQueryPlan').resolves(routingPlan);
      sandbox.stub(service, 'tryRag').resolves({ answer: '', sources: [] });
      service.ragEnabled = true; // RAG is up and simply found nothing

      const result = await service.processQuery('Search internal engineering documentation and uploaded PDFs for architecture guidelines', { threadId: 'th_rag' });

      expect(result.answer).toContain('Knowledge Base Search');
      expect(result.answer).toContain('No matching document chunks found');
      expect(result.meta.decision.selectedPath).toBe('rag-zero-hit-guidance');
    });
  });

  // E2E 2026-12-08 (S9, S11, S14): the direct path showed "No response generated." in long threads.
  describe('empty model reply on the direct path', () => {
    let service;
    const history = [
      { role: 'user', content: 'How is delivery?' },
      { role: 'assistant', content: '### Delivery Bottleneck Scorecard ...' },
    ];

    beforeEach(() => { service = new LangGraphAgentService(); });
    afterEach(() => resetChatModel());

    it('retries once without the conversation history and returns that answer', async () => {
      const invoke = jasmine.createSpy('invoke').and.returnValues(
        Promise.resolve({ content: '<think>long reasoning that never finished', response_metadata: { finish_reason: 'length' } }),
        Promise.resolve({ content: 'Here are the open issues.' }),
      );
      setChatModel({ invoke });
      const res = await service.runLlmExecutor('What open GitHub issues do we have?', { messages: history });
      expect(res.answer).toBe('Here are the open issues.');
      expect(invoke).toHaveBeenCalledTimes(2);
      const retryMessages = invoke.calls.argsFor(1)[0];
      expect(retryMessages.length).toBe(2);
      expect(retryMessages[1].content).toBe('What open GitHub issues do we have?');
    });

    it('says it could not answer, never "No response generated.", when the retry is empty too', async () => {
      setChatModel({ invoke: async () => ({ content: '<think>still thinking</think>' }) });
      const decision = { reasons: [] };
      const res = await service.runEnforcedPolicy('Post the retro to #eng', { domains: [], must_use_tools: false, allow_rag: false, intent_type: 'DIRECT_LLM' }, decision, { messages: history });
      expect(res.answer).toContain('I could not produce an answer');
      expect(res.answer).not.toContain('No response generated');
      expect(decision.reasons).toContain('empty_llm_answer');
    });
  });
});
