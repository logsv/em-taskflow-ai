import identityService from '../../src/services/identityService.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import { peopleGrowthTool } from '../../src/agent/peopleAgent.js';
import { ChatApplicationService } from '../../src/application/chat/ChatApplicationService.js';

const ROSTER = [
  { id: 'mem_alex_c', displayName: 'Alex Chen', githubUsername: 'achen', aliases: [] },
  { id: 'mem_alex_r', displayName: 'Alex Rivera', githubUsername: 'arivera', aliases: [] },
];
const CAREER_QUERY = 'Review 1-on-1 career progression notes and promotion readiness for our senior developer';
const PEOPLE_PLAN = { domains: ['people'], must_use_tools: true, allow_rag: false, confidence: 0.95 };
const PENDING = { query: CAREER_QUERY, routingPlan: PEOPLE_PLAN, missing: ['engineer'] };

describe('Pending request after a clarifying question', () => {
  let service;

  beforeEach(() => {
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
    service = new LangGraphAgentService();
    service.initialized = true;
    spyOn(service, 'ensureLlmReadyForQuery').and.resolveTo();
  });

  describe('saving it', () => {
    it('records the question when the people tool needs an engineer', async () => {
      spyOn(peopleGrowthTool, 'invoke').and.resolveTo({
        status: 'SUCCESS',
        name: peopleGrowthTool.name,
        data: { status: 'NEEDS_ENGINEER', data_availability: 'engineer_not_specified', summary: 'No engineer was specified.' },
      });
      const decision = { reasons: [], toolsUsed: [], provenance: [] };

      const query = 'Review career progression notes for Priya';
      await service.runRequiredDomainRecovery(query, PEOPLE_PLAN, decision, {});

      expect(decision.pendingRequest).toEqual({ ...PENDING, query });
    });

    it('records the question when more than one roster member matches', async () => {
      const decision = { reasons: [], toolsUsed: [], provenance: [] };

      await service.runRequiredDomainRecovery('how is alex progressing to senior', PEOPLE_PLAN, decision, {});

      expect(decision.pendingRequest).toEqual({ query: 'how is alex progressing to senior', routingPlan: PEOPLE_PLAN, missing: ['engineer'] });
    });
  });

  describe('resuming it', () => {
    let runPolicy;
    let routePlan;

    beforeEach(() => {
      runPolicy = spyOn(service, 'runEnforcedPolicy').and.resolveTo({ answer: 'Career growth for logsv', sources: [] });
      routePlan = spyOn(service, 'routeQueryPlan').and.resolveTo({ domains: [], confidence: 0.9 });
    });

    it('re-runs the original question for the @handle the reply names', async () => {
      const options = { threadId: 'th_1', pendingRequest: PENDING, entities: { engineer: 'logsv' } };

      const result = await service.processQuery('Check for @logsv', options);

      expect(runPolicy).toHaveBeenCalledWith(CAREER_QUERY, PEOPLE_PLAN, jasmine.any(Object), jasmine.objectContaining({
        entities: jasmine.objectContaining({ engineer: 'logsv' }),
      }));
      expect(routePlan).not.toHaveBeenCalled();
      expect(result.meta.decision.reasons).toContain('resumed_pending_request');
    });

    it('re-runs the original question for a unique roster name in the reply', async () => {
      await service.processQuery('Alex Rivera', { threadId: 'th_1', pendingRequest: PENDING, entities: {} });

      expect(runPolicy).toHaveBeenCalledWith(CAREER_QUERY, PEOPLE_PLAN, jasmine.any(Object), jasmine.objectContaining({
        entities: jasmine.objectContaining({ engineer: 'Alex Rivera' }),
      }));
    });

    it('accepts a listed name even when another member has it as a handle', async () => {
      identityService.getAllMembers.and.resolveTo([{ id: 'm1', displayName: 'logsv', githubUsername: 'logsv' }, { id: 'm2', displayName: 'Dana Roy', githubUsername: 'logsv' }]);
      await service.processQuery('logsv', { threadId: 'th_1', pendingRequest: PENDING, entities: {} });

      expect(runPolicy.calls.mostRecent().args[0]).toBe(CAREER_QUERY);
      expect(await service.resolveEngineerInput(CAREER_QUERY, runPolicy.calls.mostRecent().args[3])).toEqual({ engineer_id: 'm1' });
    });

    it('asks again, keeping the question, when the reply names someone not in the database', async () => {
      const result = await service.processQuery('Priya', { threadId: 'th_1', pendingRequest: PENDING, entities: {} });

      expect(runPolicy).not.toHaveBeenCalled();
      expect(result.answer).toContain('"Priya" is not in the team roster');
      expect(result.answer).toContain('Alex Chen');
      expect(result.meta.decision.pendingRequest).toEqual(PENDING);
    });

    it('treats a short reply that names no one as a new question', async () => {
      await service.processQuery('Show DORA metrics', { threadId: 'th_1', pendingRequest: PENDING, entities: {} });

      expect(routePlan).toHaveBeenCalledWith('Show DORA metrics', jasmine.any(String), jasmine.any(Object));
      expect(runPolicy.calls.mostRecent().args[0]).toBe('Show DORA metrics');
    });

    it('treats a long message as a new question even when it names an engineer', async () => {
      const query = 'What are the open pull requests and review blockers for @logsv this sprint?';

      await service.processQuery(query, { threadId: 'th_1', pendingRequest: PENDING, entities: { engineer: 'logsv' } });

      expect(runPolicy.calls.mostRecent().args[0]).toBe(query);
    });
  });
});

describe('Engineer in focus for thread state', () => {
  it('records the engineer a tool found on the roster', async () => {
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
    spyOn(peopleGrowthTool, 'invoke').and.resolveTo({
      status: 'SUCCESS',
      name: peopleGrowthTool.name,
      data: { engineer_id: 'mem_alex_c', displayName: 'Alex Chen', summary: 'Career growth for Alex Chen' },
    });
    const decision = { reasons: [], toolsUsed: [], provenance: [] };

    await new LangGraphAgentService().runRequiredDomainRecovery('career growth for Alex Chen', PEOPLE_PLAN, decision, {});

    expect(decision.focusEngineer).toEqual({ id: 'mem_alex_c', name: 'Alex Chen' });
  });

  it('records no engineer when the tool did not find one on the roster', async () => {
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
    spyOn(peopleGrowthTool, 'invoke').and.resolveTo({
      status: 'SUCCESS',
      name: peopleGrowthTool.name,
      data: { status: 'NEEDS_ENGINEER', data_availability: 'engineer_not_in_roster', summary: '"logsv" is not in the team roster.' },
    });
    const decision = { reasons: [], toolsUsed: [], provenance: [] };

    await new LangGraphAgentService().runRequiredDomainRecovery(CAREER_QUERY, PEOPLE_PLAN, decision, { entities: { engineer: 'logsv' } });

    expect(decision.focusEngineer).toBeUndefined();
  });
});

describe('Which engineer a follow-up is about', () => {
  const inThread = { contextMatrix: { engineer: { id: 'mem_alex_c', name: 'Alex Chen' } } };
  let service;
  beforeEach(() => {
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
    service = new LangGraphAgentService();
  });

  it('continues with the person the thread is about when none is named', async () => {
    expect(await service.resolveEngineerInput('Draft SBI feedback', inThread)).toEqual({ engineer_id: 'mem_alex_c', fromThread: true });
    expect(await service.resolveEngineerInput('Draft feedback for the engineer', inThread)).toEqual({ engineer_id: 'mem_alex_c', fromThread: true });
  });

  it('prefers the person named in the question', async () => {
    expect(await service.resolveEngineerInput('Draft SBI feedback for Alex Rivera', inThread)).toEqual({ engineer_id: 'mem_alex_r' });
  });

  it('asks instead of assuming for a role or an unknown person', async () => {
    expect(await service.resolveEngineerInput('Draft SBI feedback for the on-call lead', inThread)).toEqual({});
    expect(await service.resolveEngineerInput('Draft SBI feedback for Priya', inThread)).toEqual({ engineer_id: 'Priya' });
  });

  it('asks when the person in focus is no longer in the database', async () => {
    expect(await service.resolveEngineerInput('Draft SBI feedback', { contextMatrix: { engineer: { id: 'gone' } } })).toEqual({});
  });
});

describe('ChatApplicationService pending request hand-off', () => {
  const agentReturning = () => ({
    processQuery: jasmine.createSpy('processQuery').and.resolveTo({
      answer: 'ok',
      sources: [],
      meta: { decision: { selectedPath: 'capability-pipeline', routingPlan: PEOPLE_PLAN } },
    }),
  });
  const dbWith = (messages) => ({
    ensureThread: jasmine.createSpy('ensureThread').and.resolveTo({ id: 'th_1', title: 'Career' }),
    getThreadMessages: jasmine.createSpy('getThreadMessages').and.resolveTo(messages),
    saveMessage: jasmine.createSpy('saveMessage').and.resolveTo({ id: 1 }),
  });

  it('passes the pending request saved on the previous answer, and the @handle, to the agent', async () => {
    const agent = agentReturning();
    const dbService = dbWith([
      { role: 'user', content: CAREER_QUERY, metadata: {} },
      { role: 'assistant', content: 'No engineer was specified.', metadata: { pendingRequest: PENDING } },
    ]);

    await new ChatApplicationService({ dbService, agent }).processChat({ message: 'Check for @logsv', threadId: 'th_1' });

    expect(agent.processQuery).toHaveBeenCalledWith('Check for @logsv', jasmine.objectContaining({
      pendingRequest: PENDING,
      entities: jasmine.objectContaining({ engineer: 'logsv' }),
    }));
  });

  it('passes no pending request when the previous answer did not ask for one', async () => {
    const agent = agentReturning();
    const dbService = dbWith([
      { role: 'user', content: CAREER_QUERY, metadata: {} },
      { role: 'assistant', content: 'Here is the analysis.', metadata: { selectedPath: 'capability-pipeline' } },
    ]);

    await new ChatApplicationService({ dbService, agent }).processChat({ message: 'Check for @logsv', threadId: 'th_1' });

    expect(agent.processQuery.calls.mostRecent().args[1].pendingRequest).toBeNull();
  });
});
