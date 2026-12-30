import { planSteps, runSteps, systemsInSteps } from '../../src/agent/steps.js';
import { createIntegrationReadTool, runWithIntegrationEvidence } from '../../src/agent/integrationAgents.js';
import { renderWorkItems, workItemsIn } from '../../src/agent/workItems.js';
import { createNativeGithubTools } from '../../src/mcp/github.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';

const QUESTION = 'Find the blocked tickets, then check whether their pull requests are stuck.';
const JIRA_STEP = { system: 'jira', request: 'Find the blocked tickets' };
const GITHUB_STEP = { system: 'github', request: 'Which of these pull requests are stuck?' };
const read = (over) => ({ toolsUsed: ['jira_read'], asks: [], toolOutputs: ['{"issues":[]}'], focus: [{ integration: 'jira', ids: ['ENG-1', 'ENG-2'] }], ...over });

describe('Questions in several steps (SCRUM-66)', () => {
  it('are questions about two systems where one part needs the other', () => {
    expect(systemsInSteps(QUESTION)).toEqual(['jira', 'github']);
    expect(systemsInSteps('Which overdue tickets have an open pull request?')).toEqual(['jira', 'github']);
    for (const other of [
      'Show my open Jira tickets and my open GitHub pull requests.',
      'Which tickets are blocked?',
      'Analyze delivery bottlenecks in Jira tickets, then check their pull requests.',
      'Post the blocked tickets to Slack, then create their Jira issues.',
    ]) expect(systemsInSteps(other)).withContext(other).toEqual([]);
  });

  it('are planned with the named systems only, and no model call for other questions', async () => {
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { steps: [JIRA_STEP, GITHUB_STEP] } });
    const plan = await planSteps(QUESTION, { llm });
    expect(plan.domains).toEqual(['jira', 'github']);
    expect(plan.steps).toEqual([JIRA_STEP, GITHUB_STEP]);
    const { schema } = llm.calls.mostRecent().args[0];
    expect(schema.safeParse({ steps: [JIRA_STEP, { system: 'slack', request: 'x' }] }).success).toBeFalse();
    expect(await planSteps('Which tickets are blocked?', { llm })).toBeNull();
    expect(llm).toHaveBeenCalledTimes(1);
  });

  it('go back to the planner when the model gives no usable steps', async () => {
    expect(await planSteps(QUESTION, { llm: async () => ({ value: { steps: [JIRA_STEP, JIRA_STEP] } }) })).toBeNull();
    expect(await planSteps(QUESTION, { llm: async () => { throw new Error('down'); } })).toBeNull();
  });

  it('carry the ticket keys from one step to the next', async () => {
    const reads = jasmine.createSpy('read').and.returnValues(
      Promise.resolve(read()),
      Promise.resolve(read({ toolsUsed: ['github_read'], toolOutputs: ['{"items":[]}'], focus: [{ integration: 'github', ids: ['7'], ticketKeys: ['ENG-1'] }] })),
    );
    const result = await runSteps([JIRA_STEP, GITHUB_STEP], QUESTION, {}, { read: reads });
    expect(reads.calls.argsFor(0)[2].within).toEqual([]);
    expect(reads.calls.argsFor(1)[2].within[0].mentions).toEqual(['ENG-1', 'ENG-2']);
    expect(reads.calls.argsFor(1)[2].readAll).toBeFalse();
    expect(result.toolsUsed).toEqual(['jira_read', 'github_read']);
    expect(result.focus.map((f) => f.integration)).toEqual(['jira', 'github']);

    const back = jasmine.createSpy('read').and.returnValues(Promise.resolve(read({ focus: [{ integration: 'github', ids: ['7'], ticketKeys: ['ENG-9'] }] })), Promise.resolve(read()));
    await runSteps([GITHUB_STEP, JIRA_STEP], QUESTION, {}, { read: back });
    expect(back.calls.argsFor(1)[2].within[0].ids).toEqual(['ENG-9']);
  });

  it('read all the linked records when the step asks something about them', async () => {
    const readAll = async (request) => {
      const reads = jasmine.createSpy('read').and.resolveTo(read());
      await runSteps([JIRA_STEP, { system: 'github', request }], QUESTION, {}, { read: reads });
      return reads.calls.argsFor(1)[2].readAll;
    };
    expect(await readAll('Check whether these pull requests are stuck')).toBeTrue();
    expect(await readAll('Tell me who opened them')).toBeTrue();
    expect(await readAll('Show the status of these tickets')).toBeTrue();
    expect(await readAll('Show these tickets with status Done')).toBeFalse();
    expect(await readAll('Tell me which of these are waiting for review')).toBeFalse();
  });

  it('take the keys from the text of a record that was opened, or of a message', async () => {
    const reads = jasmine.createSpy('read').and.returnValues(Promise.resolve(read({ toolOutputs: ['{"text":"Deploy freeze until ENG-7 is done"}'], focus: [] })), Promise.resolve(read()));
    await runSteps([{ system: 'slack', request: 'Find the message' }, JIRA_STEP], QUESTION, {}, { read: reads });
    expect(reads.calls.argsFor(1)[2].within[0].ids).toEqual(['ENG-7']);
  });

  const lastSystem = async (first) => {
    const reads = jasmine.createSpy('read').and.resolveTo(first);
    const { toolOutputs } = await runSteps([JIRA_STEP, GITHUB_STEP], QUESTION, {}, { read: reads });
    expect(reads).toHaveBeenCalledTimes(1);
    return renderWorkItems(workItemsIn(toolOutputs), true);
  };

  it('stop at a step that failed, and the answer says which were not reached', async () => {
    const failed = '{"status":"UNAVAILABLE","service":"jira","message":"Jira answered 502."}';
    const answer = await lastSystem(read({ toolOutputs: [failed], focus: [] }));
    expect(answer).toContain('**Jira**: could not be read');
    expect(answer).toContain('GitHub was not checked: the Jira step failed (Jira answered 502)');
  });

  it('stop when there is nothing to go on with', async () => {
    const none = '{"issues":[],"total":0,"source":"jira_live_api"}';
    expect(await lastSystem(read({ toolOutputs: [none], focus: [{ integration: 'jira', ids: [] }] }))).toContain('GitHub was not checked: Jira gave no Jira ticket to go on with');
  });

  it('find the pull requests that name the tickets, whatever else the model filled in', async () => {
    const item = (number, title, body = '') => ({ number, title, body, state: 'open', html_url: `https://github.com/a/b/pull/${number}`, pull_request: {}, created_at: '2020-01-01T00:00:00Z' });
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map([[1, { reviewRequests: { totalCount: 0 } }]]));
    spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 3, items: [item(1, 'ENG-1 Fix login'), item(2, 'ENG-10 Other'), item(3, 'Retry', 'Closes ENG-2')] });
    const linked = { integration: 'github', tool: 'search_issues', args: { query: 'is:pr' }, mentions: ['ENG-1', 'ENG-2'], note: 'Only pull requests that name one of the 2 tickets.' };
    const { outputs, focus } = await runWithIntegrationEvidence(() => createIntegrationReadTool('github', createNativeGithubTools()).invoke({ issue_number: 1, text: 'stuck', state: 'open' }), '', [linked]);
    expect(githubClient.searchIssues.calls.mostRecent().args[0]).toBe('is:pr is:open');
    expect(JSON.parse(outputs[0]).items.map((i) => i.number)).toEqual([1, 3]);
    expect(focus[0].ticketKeys).toEqual(['ENG-1', 'ENG-2']);
    const answer = renderWorkItems(workItemsIn(outputs), true);
    expect(answer).toContain('2 of the 2 open pull requests are stalled (open for more than 24 hours), has no reviewer: 1');
    expect(answer).toContain('stalled, has no reviewer');

    githubClient.getOpenPrStates.and.rejectWith(new Error('502'));
    const unknown = await runWithIntegrationEvidence(() => createIntegrationReadTool('github', createNativeGithubTools()).invoke({}), '', [linked]);
    expect(JSON.parse(unknown.outputs[0]).note).toContain('GitHub did not say what the open pull requests wait for.');
  });
});
