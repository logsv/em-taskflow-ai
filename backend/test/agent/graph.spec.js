import sinon from 'sinon';
import { expect } from 'chai';
import { initializeAgent, executeAgentQuery, resetAgent } from '../../src/agent/graph.js';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { createIntegrationReadTool } from '../../src/agent/integrationAgents.js';
import { z } from 'zod';

describe('Agent Graph', () => {
  let sandbox;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    await resetAgent();
  });

  afterEach(async () => {
    sandbox.restore();
    await resetAgent();
  });

  it('should initialize the agent without errors', async () => {
    const mockLlm = {
      bind: function() { return this; },
      bindTools: function() { return this; },
      invoke: sandbox.stub().resolves({ content: '', tool_calls: [] }),
    };
    const mockAgent = { name: 'mock_agent' };
    const mockCompile = sandbox.stub().returns({});

    await initializeAgent({
      llm: mockLlm,
      deliveryAgent: mockAgent,
      doraAgent: mockAgent,
      sprintAgent: mockAgent,
      roadmapAgent: mockAgent,
      createSupervisor: () => ({ compile: mockCompile }),
      skipMcpInit: true,
    });

    expect(mockCompile.calledOnce).to.be.true;
  }, 10000);

  it('should execute a query and return evidence and response', async () => {
    const mockSupervisor = {
      invoke: sandbox.stub().resolves({
        messages: [
          {
            role: 'assistant',
            content: 'This is a test summary response.',
            tool_calls: [{ name: 'transfer_to_delivery_agent' }],
          },
        ],
        evidence: { delivery: ['Test evidence'] },
      }),
    };

    const mockLlm = {
      bind: function() { return this; },
      bindTools: function() { return this; },
      invoke: sandbox.stub().resolves({ content: '', tool_calls: [] }),
    };
    const mockAgent = { name: 'mock_agent' };

    await initializeAgent({
      llm: mockLlm,
      deliveryAgent: mockAgent,
      doraAgent: mockAgent,
      sprintAgent: mockAgent,
      roadmapAgent: mockAgent,
      createSupervisor: () => mockSupervisor,
      skipMcpInit: true,
    });

    const result = await executeAgentQuery('Show me open delivery bottlenecks.', {
      routingPlan: { domains: ['delivery'], allow_rag: false },
    });

    expect(result).to.have.property('response', 'This is a test summary response.');
    expect(result.evidence).to.have.property('delivery');
    expect(result.evidence.delivery[0]).to.equal('Test evidence');
    expect(mockSupervisor.invoke.calledOnce).to.be.true;
  }, 10000);

  it('gives the supervisor read-only integration workers and returns their raw tool outputs as evidence', async () => {
    const mockLlm = {
      bind: function() { return this; },
      bindTools: function() { return this; },
      invoke: sandbox.stub().resolves({ content: '', tool_calls: [] }),
    };
    const jiraSearch = new DynamicStructuredTool({
      name: 'jira_search',
      description: 'search',
      schema: z.object({ jql: z.string() }),
      func: async () => JSON.stringify({ total: 7, issues: [] }),
    });
    const workerTool = createIntegrationReadTool('jira', [jiraSearch]);
    let supervisorAgents = [];

    await initializeAgent({
      llm: mockLlm,
      skipMcpInit: true,
      integrationTools: { jira: [jiraSearch] },
      createSupervisor: ({ agents }) => {
        supervisorAgents = agents;
        return {
          // Stands in for the jira worker calling its one tool during the supervisor run.
          invoke: async () => {
            await workerTool.invoke({ action: 'jira_search', jql: 'project = WEB' });
            return { messages: [{ role: 'assistant', name: 'jira_agent', content: 'There are 7 open issues in WEB.' }] };
          },
        };
      },
    });

    const names = supervisorAgents.map((a) => a.name);
    expect(names).to.include('jira_agent');
    expect(names).to.not.include('slack_agent');
    expect(names.length).to.equal(11);

    const result = await executeAgentQuery('How many open issues in WEB?', { routingPlan: { domains: ['jira'], allow_rag: false } });
    expect(result.toolOutputs).to.include(JSON.stringify({ total: 7, issues: [] }));
    expect(result.response).to.equal('There are 7 open issues in WEB.');
  }, 10000);

  it('should isolate active turn messages from previous conversation turns', async () => {
    const { getCurrentTurnMessages, isWorkerOrAssistantMessage } = await import('../../src/agent/graph.js');
    const pastMessages = [
      { role: 'user', content: 'Check delivery bottlenecks.' },
      { role: 'assistant', content: 'Turn 1 Delivery Scorecard: 7 WIP items.', tool_calls: [] },
      { role: 'user', content: 'More details in depth for Delivery Risk Index to resolve' },
    ];

    const currentTurn = getCurrentTurnMessages(pastMessages);
    expect(currentTurn.length).to.equal(0); // Only messages AFTER the latest HumanMessage are in active scratchpad
    const hasWorkerInCurrentTurn = currentTurn.some(isWorkerOrAssistantMessage);
    expect(hasWorkerInCurrentTurn).to.be.false;

    // Simulate worker returning evidence in active turn
    currentTurn.push({ role: 'tool', name: 'analyze_delivery_bottlenecks', content: 'Detailed mathematical breakdown' });
    const hasWorkerAfterRun = currentTurn.some(isWorkerOrAssistantMessage);
    expect(hasWorkerAfterRun).to.be.true;
  });
});

