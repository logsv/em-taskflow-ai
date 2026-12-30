import { AIMessage } from '@langchain/core/messages';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { z } from 'zod';
import { initializeIntegrationReader, resetIntegrationReader } from '../../src/agent/integrationReader.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import identityService from '../../src/services/identityService.js';

/** Replies with the next message, or throws it, and counts the calls. */
class ScriptedModel extends FakeListChatModel {
  constructor(replies) {
    super({ responses: ['unused'] });
    this.replies = replies;
    this.calls = 0;
  }
  bindTools() { return this; }
  async _generate() {
    const reply = this.replies[Math.min(this.calls, this.replies.length - 1)];
    this.calls += 1;
    if (reply instanceof Error) throw reply;
    return { generations: [{ text: String(reply.content), message: reply }] };
  }
}

const callTool = (name, args) => new AIMessage({ content: '', tool_calls: [{ id: 'call_1', name, args }] });

describe('Questions about connected systems', () => {
  let searches;

  beforeEach(resetIntegrationReader);
  afterEach(resetIntegrationReader);

  async function ask(replies, { domains = ['jira'], options = {}, search = async () => JSON.stringify({ status: 'SUCCESS', total: 7 }) } = {}) {
    const llm = new ScriptedModel(replies);
    searches = [];
    const tool = (name, field) => new DynamicStructuredTool({
      name, description: name, schema: z.object({ [field]: z.string().optional() }),
      func: async (args) => { searches.push(name); return search(args); },
    });
    await initializeIntegrationReader({
      llm,
      toolGroups: { jira: [tool('jira_search', 'jql')], slack: [tool('slack_list_channels', 'cursor')] },
    });
    const decision = { mcpReady: true, reasons: [], toolsUsed: [], ragMode: 'baseline' };
    const plan = { domains, must_use_tools: true, allow_rag: false, confidence: 0.95 };
    const result = await new LangGraphAgentService().runEnforcedPolicy('How many open Jira tickets do we have?', plan, decision, { messages: [], checkIntegrationAuth: false, ...options });
    return { llm, decision, result };
  }

  it('go to that system\'s own agent with one model call', async () => {
    const { llm, decision, result } = await ask([callTool('jira_read', { status: 'open' })]);
    expect(llm.calls).toBe(1);
    expect(searches).toEqual(['jira_search']);
    expect(decision.toolsUsed).toEqual(['jira_read']);
    expect(decision.selectedPath).toBe('integration-agents');
    expect(result.evidence).toEqual([JSON.stringify({ status: 'SUCCESS', total: 7 })]);
  });

  it('keep a failed read as evidence', async () => {
    const { decision, result } = await ask([callTool('jira_read', { status: 'open' })], { search: async () => { throw new Error('Jira answered 502'); } });
    expect(decision.selectedPath).toBe('integration-agents');
    expect(JSON.parse(result.evidence[0])).toEqual(jasmine.objectContaining({ status: 'FAILED', service: 'jira', message: 'Jira answered 502' }));
  });

  it('ask the user when the request leaves a person open', async () => {
    spyOn(identityService, 'getAllMembers').and.resolveTo([{ id: 'm1', displayName: 'Sam Lee' }, { id: 'm2', displayName: 'Sam Roy' }]);
    const { decision, result } = await ask([callTool('jira_read', { status: 'open', person: 'Sam' })]);
    expect(decision.selectedPath).toBe('clarification');
    expect(result.answer).toContain('Sam Lee, Sam Roy');
    expect(searches).toEqual([]);
  });

  it('about the last answer keep to its records, also while the user is asked something', async () => {
    const last = { integration: 'jira', tool: 'jira_search', args: { jql: 'status = Blocked' }, ids: ['ENG-1', 'ENG-2'] };
    let searched;
    const found = await ask([callTool('jira_read', { priority: 'High' })], {
      options: { within: [last] },
      search: async ({ jql }) => { searched = jql; return JSON.stringify({ total: 1, record_ids: ['ENG-2'], issues: [] }); },
    });
    expect(searched).toContain('key in (ENG-1, ENG-2) AND priority = High');
    expect(found.decision.recordFocus[0].ids).toEqual(['ENG-2']);

    resetIntegrationReader();
    spyOn(identityService, 'getAllMembers').and.resolveTo([]);
    const asked = await ask([callTool('jira_read', { person: 'Zed' })], { options: { within: [last] } });
    expect(asked.decision.selectedPath).toBe('clarification');
    expect(asked.decision.recordFocus).toEqual([last]);
  });

  it('are not answered when the agent read nothing', async () => {
    const { decision, result } = await ask([new AIMessage('There are 12 open tickets.')]);
    expect(decision.selectedPath).toBe('tooling-required-fallback');
    expect(result.answer).toContain('could not gather tool-backed workspace evidence');
  });

  it('report the model\'s own error when it is down', async () => {
    await expectAsync(ask([new Error('LLM unavailable')])).toBeRejectedWithError(/LLM unavailable/);
  });

  it('name a system that could not be read next to the ones that were', async () => {
    const { decision, result } = await ask([callTool('jira_read', { status: 'open' })], { domains: ['jira', 'github'] });
    expect(decision.selectedPath).toBe('integration-agents');
    expect(decision.policy.missingDomains).toEqual(['github']);
    expect(result.evidence.map((e) => JSON.parse(e).status)).toEqual(['SUCCESS', 'FAILED']);
  });
});
