import { ChatApplicationService } from '../../src/application/chat/ChatApplicationService.js';

describe('ChatApplicationService', () => {
  it('processes chat, persists both messages, and returns normalized response data', async () => {
    const dbService = {
      ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_123' }),
      saveMessage: jasmine.createSpy('saveMessage')
        .and.resolveTo({ id: 11 })
        .and.resolveTo({ id: 12 }),
    };
    const agent = {
      processQuery: jasmine.createSpy('processQuery').and.resolveTo({
        answer: 'Grounded answer',
        sources: [
          {
            pageContent: 'Chunk text',
            metadata: { filename: 'doc.pdf', chunkIndex: 0 },
          },
        ],
        meta: {
          traceId: 'trace_123',
          decision: {
            selectedPath: 'llm-only',
            routingPlan: { domains: [] },
          },
        },
      }),
    };
    const service = new ChatApplicationService({ dbService, agent });

    const result = await service.processChat({
      message: 'Hello',
      sessionContext: {
        sessionId: 'sess_123',
        threadId: 'th_123',
      },
      requestId: 'req_123',
      ragMode: 'baseline',
    });

    expect(dbService.ensureThread).toHaveBeenCalledWith('th_123', 'Hello', 'sess_123');
    expect(agent.processQuery).toHaveBeenCalledWith('Hello', jasmine.objectContaining({
      threadId: 'th_123',
      sessionId: 'sess_123',
      userId: null, // no dummy user when the session has none
      ragMode: 'baseline',
    }));
    expect(dbService.saveMessage.calls.count()).toBe(2);
    expect(result.messageId).toBe(12);
    expect(result.threadId).toBe('th_123');
    expect(result.sessionId).toBe('sess_123');
    expect(result.answer).toBe('Grounded answer');
    expect(result.traceId).toBe('trace_123');
    expect(result.sources.length).toBe(1);
    expect(result.feedbackToken).toBe(12);
  });

  it('passes the integrations the agent could not use to the UI as authRequired, keeping its answer', async () => {
    const dbService = {
      ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_999' }),
      saveMessage: jasmine.createSpy('saveMessage')
        .and.resolveTo({ id: 21 })
        .and.resolveTo({ id: 22 }),
    };
    const authRequired = [{ provider: 'github', label: 'GitHub', reason: 'disconnected', blocking: true, authorizationUrl: 'https://example.test/github-auth' }];
    const agent = {
      processQuery: jasmine.createSpy('processQuery').and.resolveTo({
        answer: '### 🔌 Connect an integration to answer this',
        sources: [],
        meta: {
          decision: {
            selectedPath: 'auth-required',
            routingPlan: { domains: ['github'] },
            authRequired,
          },
        },
      }),
    };
    const service = new ChatApplicationService({ dbService, agent });

    const result = await service.processChat({
      message: 'Show my PRs',
      sessionContext: { sessionId: 'sess_123', threadId: 'th_999' },
      requestId: 'req_456',
    });

    expect(result.answer).toBe('### 🔌 Connect an integration to answer this');
    expect(result.meta.authRequired).toEqual(authRequired);
  });

  it('adds no authRequired when every integration was usable', async () => {
    const dbService = {
      ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_1' }),
      saveMessage: jasmine.createSpy('saveMessage').and.resolveTo({ id: 31 }),
    };
    const agent = {
      processQuery: jasmine.createSpy('processQuery').and.resolveTo({
        answer: 'PR list',
        sources: [],
        meta: { decision: { selectedPath: 'integration-agents', routingPlan: { domains: ['github'] } } },
      }),
    };
    const result = await new ChatApplicationService({ dbService, agent }).processChat({ message: 'Show my PRs', requestId: 'r' });
    expect(result.answer).toBe('PR list');
    expect(result.meta.authRequired).toBeUndefined();
  });

  it('hands the agent the last answer in full, but not a question we asked', async () => {
    const ask = async (metadata) => {
      const dbService = {
        ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_1' }),
        getThreadMessages: jasmine.createSpy('getThreadMessages').and.resolveTo([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'WIP is 7.\nLimit 5.', metadata }]),
        saveMessage: jasmine.createSpy('saveMessage').and.resolveTo({ id: 1 }),
      };
      const agent = { processQuery: jasmine.createSpy('processQuery').and.resolveTo({ answer: 'ok', sources: [], meta: { decision: {} } }) };
      await new ChatApplicationService({ dbService, agent }).processChat({ message: 'Audit your last answer', threadId: 'th_1' });
      return agent.processQuery.calls.mostRecent().args[1].previousAnswer;
    };
    expect(await ask({})).toBe('WIP is 7.\nLimit 5.');
    expect(await ask({ needsClarification: true })).toBeNull();
    expect(await ask({ summaryAgent: { composed: false, reason: 'asked_for_input' } })).toBeNull();
  });

  it('hands the agent the records of the previous answer only', async () => {
    const recordFocus = [{ integration: 'jira', tool: 'jira_search', args: {}, ids: ['ENG-1'] }];
    const ask = async (...metadata) => {
      const dbService = {
        ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_1' }),
        getThreadMessages: jasmine.createSpy('getThreadMessages').and.resolveTo(metadata.flatMap((m) => [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a', metadata: m }])),
        saveMessage: jasmine.createSpy('saveMessage').and.resolveTo({ id: 1 }),
      };
      const agent = { processQuery: jasmine.createSpy('processQuery').and.resolveTo({ answer: 'ok', sources: [], meta: { decision: {} } }) };
      await new ChatApplicationService({ dbService, agent }).processChat({ message: 'Which of those are overdue?', threadId: 'th_1' });
      return agent.processQuery.calls.mostRecent().args[1].recordFocus;
    };
    expect(await ask({}, { recordFocus })).toEqual(recordFocus);
    expect(await ask({ recordFocus }, {})).toBeNull();
  });

  it('after answering, records the turn in the thread state and offers the saved messages for summarising', async () => {
    const dbService = {
      ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_mem', title: 'Career' }),
      getThreadMessages: jasmine.createSpy('getThreadMessages').and.resolveTo([{ id: 1, role: 'user', content: 'earlier' }]),
      saveMessage: jasmine.createSpy('saveMessage').and.returnValues(Promise.resolve({ id: 2 }), Promise.resolve({ id: 3 })),
    };
    const decision = { selectedPath: 'capability-pipeline', routingPlan: { domains: ['people'] }, capabilities: ['people_growth'], focusEngineer: { id: 'mem_1', name: 'Alex Chen' } };
    const agent = { processQuery: jasmine.createSpy('processQuery').and.resolveTo({ answer: 'ok', sources: [], meta: { decision } }) };
    const threadState = {
      getThreadFactMatrix: jasmine.createSpy('getThreadFactMatrix').and.resolveTo({}),
      buildStateDelta: jasmine.createSpy('buildStateDelta').and.returnValue({ version: 2 }),
      mergeThreadState: jasmine.createSpy('mergeThreadState').and.resolveTo({}),
      formatMatrixAsSystemPrompt: () => '',
    };
    const threadSummary = {
      getSummary: jasmine.createSpy('getSummary').and.resolveTo({ summary: 'Earlier summary.', summarizedThroughId: null }),
      updateRollingSummary: jasmine.createSpy('updateRollingSummary').and.resolveTo(null),
    };

    await new ChatApplicationService({ dbService, agent, threadState, threadSummary }).processChat({ message: 'How is Alex?', threadId: 'th_mem' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(agent.processQuery.calls.mostRecent().args[1].history[0].content).toContain('Earlier summary.');
    expect(threadState.buildStateDelta).toHaveBeenCalledWith({ query: 'How is Alex?', decision });
    expect(threadState.mergeThreadState).toHaveBeenCalledWith('th_mem', { version: 2 });
    const [threadId, saved] = threadSummary.updateRollingSummary.calls.mostRecent().args;
    expect(threadId).toBe('th_mem');
    expect(saved.map((m) => m.id)).toEqual([1, 2, 3]);
  });
});
