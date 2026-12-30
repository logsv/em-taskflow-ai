import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { HumanMessage } from '@langchain/core/messages';
import {
  INTEGRATIONS,
  createIntegrationAgents,
  createIntegrationReadTool,
  runWithIntegrationEvidence,
} from '../../src/agent/integrationAgents.js';
import identityService from '../../src/services/identityService.js';
import { SEARCH_OPTIONS, fitToQuestion, periodRange, withSelf } from '../../src/agent/integrationOptions.js';
import { getJiraTools } from '../../src/mcp/jira.js';
import { getGithubTools } from '../../src/mcp/github.js';
import { getNotionTools } from '../../src/mcp/notion.js';
import { getGoogleTools } from '../../src/mcp/google.js';
import { getSlackTools } from '../../src/mcp/slack.js';

const mockLlm = { bind() { return this; }, bindTools() { return this; }, invoke: async () => ({ content: '' }) };

function fakeTool(name, shape, impl) {
  const spy = jasmine.createSpy(name).and.callFake(impl || (async (args) => JSON.stringify({ source: name, args })));
  const tool = new DynamicStructuredTool({ name, description: `${name} tool`, schema: z.object(shape), func: spy });
  return { tool, spy };
}

async function realToolGroups() {
  const [jira, github, notion, calendar, slack] = await Promise.all([getJiraTools(), getGithubTools(), getNotionTools(), getGoogleTools(), getSlackTools()]);
  return { jira, github, notion, calendar, slack };
}

describe('Integration worker agents (ADR-012)', () => {
  it('builds one read tool per integration and never exposes a write tool', async () => {
    const groups = await realToolGroups();
    for (const integration of INTEGRATIONS) {
      const tool = createIntegrationReadTool(integration, groups[integration]);
      expect(tool.name).toBe(`${integration}_read`);
    }
  });

  it('never runs a write tool, even when one is loaded next to the reads', async () => {
    const post = fakeTool('slack_post_message', { channel: z.string(), text: z.string() });
    const list = fakeTool('slack_list_channels', { limit: z.number().default(20) });
    const read = createIntegrationReadTool('slack', [post.tool, list.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('text');
    await read.invoke({ channel: 'eng', text: 'hello' });
    expect(post.spy).not.toHaveBeenCalled();
    expect(list.spy).toHaveBeenCalled();
  });

  it('describes reads by their fields, never by a tool name the model could call instead', async () => {
    const groups = await realToolGroups();
    for (const integration of INTEGRATIONS) {
      const tool = createIntegrationReadTool(integration, groups[integration]);
      expect(Object.keys(tool.schema.shape)).withContext(integration).not.toContain('action');
      for (const loaded of groups[integration]) {
        expect(tool.description).withContext(integration).not.toContain(loaded.name);
      }
    }
  });

  it('picks the read from the fields the call fills', async () => {
    const search = fakeTool('jira_search', { jql: z.string(), max_results: z.number().default(20) });
    const issue = fakeTool('jira_get_issue', { issue_key: z.string() });
    const sprint = fakeTool('jira_get_sprint_report', { sprint_id: z.string(), board_id: z.string().optional() });
    const read = createIntegrationReadTool('jira', [search.tool, issue.tool, sprint.tool]);

    expect(JSON.parse(await read.invoke({ issue_key: 'SCRUM-5' })).source).toBe('jira_get_issue');
    expect(JSON.parse(await read.invoke({ sprint_id: 'active' })).source).toBe('jira_get_sprint_report');
    expect(JSON.parse(await read.invoke({ status: 'open' })).source).toBe('jira_search');
  });

  it('lists open pull requests when a GitHub call fills no search, issue or time field', async () => {
    const prs = fakeTool('get_pull_requests', { owner: z.string().optional(), repo: z.string().optional(), state: z.string().default('open') });
    const read = createIntegrationReadTool('github', [prs.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('state');
    const out = JSON.parse(await read.invoke({ owner: '', repo: '' }));
    expect(out.source).toBe('get_pull_requests');
    expect(out.args).toEqual({ state: 'open' });
  });

  it('creates one worker per integration that has tools, each named for its router domain', async () => {
    const groups = await realToolGroups();
    expect([...createIntegrationAgents(groups, { llm: mockLlm }).keys()])
      .toEqual(['jira', 'github', 'notion', 'calendar', 'slack']);
    expect([...createIntegrationAgents({ jira: groups.jira }, { llm: mockLlm }).keys()]).toEqual(['jira']);
    expect(createIntegrationReadTool('jira', [])).toBeNull();
  });

  it('lists the signed-in user\'s calendar without a user field the model could fill with a name', async () => {
    const events = fakeTool('get_calendar_events', { calendarId: z.string().optional(), user: z.string().optional(), timeMin: z.string(), timeMax: z.string(), max_results: z.number() });
    const read = createIntegrationReadTool('calendar', [events.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('user');
    const out = JSON.parse(await read.invoke({ period: 'today', user: 'logsv' }));
    expect(out.args).toEqual({ ...periodRange('today'), max_results: 25 });
  });

  it('lists calendar events for the chosen period, without date fields the model could fill', async () => {
    const events = fakeTool('get_calendar_events', { calendarId: z.string().optional(), timeMin: z.string().optional(), timeMax: z.string().optional(), max_results: z.number() });
    const read = createIntegrationReadTool('calendar', [events.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('timeMin');
    expect(Object.keys(read.schema.shape)).not.toContain('timeMax');
    const out = JSON.parse(await read.invoke({ period: 'next_week', timeMin: '2023-01-01T00:00:00Z' }));
    expect(out.args).toEqual({ ...periodRange('next_week'), max_results: 25 });
  });

  it('reads a sprint report from sprint_id alone, without a board_id the model could fill', async () => {
    const sprint = fakeTool('jira_get_sprint_report', { sprint_id: z.string().default('active'), board_id: z.string().default('main_board') });
    const read = createIntegrationReadTool('jira', [sprint.tool]);
    expect(Object.keys(read.schema.shape)).toEqual(['sprint_id']);
    const out = JSON.parse(await read.invoke({ sprint_id: 'active', board_id: 'BOARD-42' }));
    expect(out.args.board_id).not.toBe('BOARD-42');
  });

  it('passes only the chosen read\'s own fields to the underlying tool', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const issue = fakeTool('issue_read', { owner: z.string().optional(), repo: z.string().optional(), issue_number: z.number() });
    const read = createIntegrationReadTool('github', [search.tool, issue.tool]);

    const out = JSON.parse(await read.invoke({ type: 'issue', state: 'open', issue_number: 7 }));
    expect(out.source).toBe('issue_read');
    expect(out.args).toEqual({ issue_number: 7 });
    expect(search.spy).not.toHaveBeenCalled();
  });

  it('asks for a missing issue key instead of falling back to a default one', async () => {
    const issue = fakeTool('jira_get_issue', { issue_key: z.string().default('ENG-104') });
    const read = createIntegrationReadTool('jira', [issue.tool]);
    const out = JSON.parse(await read.invoke({}));
    expect(out.status).toBe('INVALID_INPUT');
    expect(out.message).toContain('issue_key');
    expect(issue.spy).not.toHaveBeenCalled();
  });

  it('reports a failing read as FAILED instead of throwing', async () => {
    const broken = fakeTool('slack_list_channels', { limit: z.number().default(20) }, async () => { throw new Error('socket hang up'); });
    const read = createIntegrationReadTool('slack', [broken.tool]);
    const out = JSON.parse(await read.invoke({}));
    expect(out).toEqual(jasmine.objectContaining({ status: 'FAILED', service: 'slack', action: 'slack_list_channels' }));
    expect(out.message).toContain('socket hang up');
  });

  it('records raw outputs for the request it runs in, and only that request', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const read = createIntegrationReadTool('github', [search.tool]);

    const [a, b] = await Promise.all([
      runWithIntegrationEvidence(async () => read.invoke({ type: 'issue', label: 'a' })),
      runWithIntegrationEvidence(async () => read.invoke({ type: 'issue', label: 'b' })),
    ]);
    expect(a.outputs.length).toBe(1);
    expect(a.outputs[0]).toContain('label:\\"a');
    expect(b.outputs.length).toBe(1);
    expect(b.outputs[0]).toContain('label:\\"b');
    expect(a.result).toBe(a.outputs[0]);

    // Outside a request there is nothing to record into, and the read still works.
    expect(await read.invoke({ type: 'issue', text: 'x' })).toContain('"query":"is:issue x"');
  });

  it('records the read tool name only when the integration was actually called', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const issue = fakeTool('jira_get_issue', { issue_key: z.string() });
    const githubRead = createIntegrationReadTool('github', [search.tool]);
    const jiraRead = createIntegrationReadTool('jira', [issue.tool]);

    const ran = await runWithIntegrationEvidence(async () => githubRead.invoke({ type: 'issue', state: 'open' }));
    expect(ran.toolsUsed).toEqual(['github_read']);

    const failed = await runWithIntegrationEvidence(async () => {
      const boom = fakeTool('search_issues', { query: z.string() }, async () => { throw new Error('socket hang up'); });
      return createIntegrationReadTool('github', [boom.tool]).invoke({ type: 'issue' });
    });
    expect(failed.toolsUsed).toEqual(['github_read']);

    const notRun = await runWithIntegrationEvidence(async () => jiraRead.invoke({}));
    expect(notRun.toolsUsed).toEqual([]);
    expect(notRun.outputs.length).toBe(1);
  });

  it("sends each worker's own rules to the model as its system prompt", async () => {
    class RecordingModel extends FakeListChatModel {
      seen = [];
      bindTools() { return this; }
      async _generate(messages, options, runManager) {
        this.seen.push(messages);
        return super._generate(messages, options, runManager);
      }
    }
    const llm = new RecordingModel({ responses: ['done'] });
    const tools = { github: [new DynamicStructuredTool({ name: 'search_issues', description: 'Search issues', schema: z.object({ query: z.string() }), func: async () => '[]' })] };
    const agent = createIntegrationAgents(tools, { llm }).get('github');
    await agent.invoke({ messages: [new HumanMessage('List open GitHub issues')] });

    const [first] = llm.seen[0];
    expect(first._getType()).toBe('system');
    expect(first.text).toContain('You are the GitHub specialist');
    expect(first.text).toContain('Never invent IDs');
    expect(first.text).toContain('Fill only the fields the request gives you a value for');
    expect(first.text).not.toContain('Pick the one action');
  });
});

describe('Search built from the options an agent picks', () => {
  const NOW = new Date(2026, 11, 25, 14, 0); // a Friday
  beforeEach(() => spyOn(identityService, 'getAllMembers').and.resolveTo([
    { id: 'm1', displayName: 'Priya Rao', githubUsername: 'priya-r', email: 'priya@x.io' },
    { id: 'm2', displayName: 'Sam Lee', aliases: [] },
  ]));
  const query = async (o) => (await SEARCH_OPTIONS.github.build(o, NOW)).args.query;
  const jql = async (o) => (await SEARCH_OPTIONS.jira.build(o)).args.jql.replace(' ORDER BY updated DESC', '');

  it('builds the GitHub search', async () => {
    expect(await query({ type: 'issue', state: 'open' })).toBe('is:issue is:open');
    expect(await query({ type: 'pull_request', state: 'merged', within_days: 7 })).toBe('is:pr is:merged merged:>=2026-12-18');
    expect(await query({ review: 'required', person: 'Priya' })).toBe('is:pr review:required author:priya-r');
    expect(await query({ type: 'issue', person: 'Priya', label: 'bug' })).toBe('is:issue label:"bug" assignee:priya-r');
    expect(await query({ type: 'issue', text: 'login repo:other/private' })).toBe('is:issue login repo other/private');
    expect((await SEARCH_OPTIONS.github.build({ type: 'release', within_days: 90 })).args).toEqual({ time_window: '90d' });
  });

  it('tells the reviewer from the author', async () => {
    expect(await query({ reviewer: 'Priya', review: 'required' })).toBe('is:pr review-requested:priya-r');
  });

  it('builds the Jira search', async () => {
    expect(await jql({ due_within_days: 7 })).toBe('duedate >= startOfDay() AND duedate <= 7d');
    expect(await jql({ status: 'open', person: 'Priya' })).toBe('statusCategory != Done AND assignee = "priya@x.io"');
    expect(await jql({ status: 'done', issue_type: 'Bug', within_days: 14 })).toBe('statusCategory = Done AND issuetype = Bug AND resolved >= -14d');
    expect(await jql({ overdue: true })).toBe('duedate < startOfDay() AND statusCategory != Done');
    expect(await jql({ text: 'a" OR project = X' })).toBe('text ~ "a\\" OR project = X"');
  });

  it('asks instead of searching for someone unknown or without an account', async () => {
    expect((await SEARCH_OPTIONS.github.build({ type: 'issue', person: 'Zed' })).ask).toContain('"Zed" is not in the team roster');
    expect((await SEARCH_OPTIONS.github.build({ type: 'issue', person: 'Sam' })).ask).toContain('no github account');
    spyOn(identityService, 'getOwnerMember').and.resolveTo(null);
    expect((await SEARCH_OPTIONS.jira.build({ person: 'me' })).ask).toContain('not in the team roster');
  });

  it("reads the user's own work when the question says I, even if the model left the person out", () => {
    expect(withSelf({ state: 'merged' }, 'What did I merge this month?').person).toBe('me');
    expect(withSelf({ person: 'Priya' }, 'What did I ask Priya to do?').person).toBe('Priya');
    expect(withSelf({ state: 'open' }, 'Show me open issues').person).toBeUndefined();
    expect(withSelf({ type: 'pull_request', person: 'me' }, 'Which pull requests are waiting for my review?')).toEqual({ type: 'pull_request', reviewer: 'me' });
    expect(withSelf({ issue_number: 4 }, 'What did I write in issue 4?').person).toBeUndefined();
  });

  it('turns a period into calendar days', () => {
    const local = (y, m, d) => new Date(y, m, d).toISOString();
    expect(periodRange('today', NOW)).toEqual({ timeMin: local(2026, 11, 25), timeMax: local(2026, 11, 26) });
    expect(periodRange('this_week', NOW)).toEqual({ timeMin: local(2026, 11, 21), timeMax: local(2026, 11, 28) });
    expect(periodRange('last_week', NOW).timeMin).toBe(local(2026, 11, 14));
    expect(periodRange(undefined, NOW).timeMin).toBe(NOW.toISOString());
  });

  it('reports what the user must answer when a search could not run', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const read = createIntegrationReadTool('github', [search.tool]);
    const run = await runWithIntegrationEvidence(() => read.invoke({ type: 'issue', person: 'Zed' }));
    expect(run.asks[0]).toContain('"Zed" is not in the team roster');
    expect(run.toolsUsed).toEqual([]);
  });

  it('gives the agent the counts and keeps the full records as evidence', async () => {
    const records = JSON.stringify({ total: 1, issues: [{ key: 'ENG-1', summary: 'Login', status: 'To Do', priority: null }], source: 'jira_live_api' });
    const search = new DynamicStructuredTool({ name: 'jira_search', description: 'd', schema: z.object({ jql: z.string(), max_results: z.number() }), func: async () => records });
    const run = await runWithIntegrationEvidence(() => createIntegrationReadTool('jira', [search]).invoke({ status: 'open' }));
    expect(run.result).toContain('Jira: 1 records found');
    expect(run.outputs).toEqual([records]);
  });

  it('reads Notion task databases only when the request is for tasks', async () => {
    const search = fakeTool('notion_search', { query: z.string() });
    const tasks = fakeTool('notion_list_tasks', {});
    const read = createIntegrationReadTool('notion', [search.tool, tasks.tool]);
    expect(JSON.parse(await read.invoke({ tasks: true })).source).toBe('notion_list_tasks');
    expect(JSON.parse(await read.invoke({ text: 'onboarding' })).source).toBe('notion_search');
  });

  it('builds the task filters, and lists the user\'s own tasks even without a team profile', async () => {
    const tasks = fakeTool('notion_list_tasks', { overdue: z.boolean().optional(), assignee: z.string().optional(), mine: z.boolean().optional() });
    const read = createIntegrationReadTool('notion', [fakeTool('notion_search', { query: z.string() }).tool, tasks.tool]);
    spyOn(identityService, 'findMemberCandidates').and.resolveTo([{ displayName: 'Priya Sharma' }]);
    spyOn(identityService, 'getOwnerMember').and.resolveTo(null);
    const args = async (input) => { return JSON.parse(await read.invoke(input)).args; };
    expect(await args({ overdue: true })).toEqual({ overdue: true });
    expect(await args({ tasks: true, person: 'Priya' })).toEqual({ assignee: 'Priya Sharma' });
    expect(await args({ tasks: true, person: 'me' })).toEqual({ mine: true });
    expect(JSON.parse(await read.invoke({ text: 'onboarding', person: 'Priya' })).source).toBe('notion_search');
  });

  it('runs releases through the deployment read', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const events = fakeTool('get_dora_events', { time_window: z.string() });
    const read = createIntegrationReadTool('github', [search.tool, events.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('time_window');
    expect(JSON.parse(await read.invoke({ type: 'release' })).source).toBe('get_dora_events');
  });
});

describe('fitToQuestion', () => {
  it('takes "blocked" and the review state from the question\'s own words', () => {
    expect(fitToQuestion({ status: 'open' }, 'Show the open tickets that are blocked', 'jira').status).toBe('blocked');
    expect(fitToQuestion({ status: 'open' }, 'Show the open tickets that are not blocked', 'jira').status).toBe('open');
    expect(fitToQuestion({ type: 'pull_request' }, 'Which of them need changes?', 'github').review).toBe('changes_requested');
    expect(fitToQuestion({ type: 'pull_request' }, 'Which are waiting for review?', 'github').review).toBe('required');
    expect(fitToQuestion({ type: 'pull_request' }, 'Which are approved?', 'github').review).toBe('approved');
    expect(fitToQuestion({ type: 'pull_request' }, 'Which are not yet approved?', 'github').review).toBeUndefined();
    expect(fitToQuestion({ type: 'pull_request' }, "Which aren't approved?", 'github').review).toBeUndefined();
    expect(fitToQuestion({ type: 'issue' }, 'Which issues need changes?', 'github').review).toBeUndefined();
  });

  const jira = (options, question) => fitToQuestion(options, question, 'jira');

  it('reads "tasks" as all open work unless the question names the type', () => {
    expect(jira({ status: 'open', issue_type: 'Task' }, 'List all open tasks')).toEqual({ status: 'open' });
    expect(jira({ status: 'open', issue_type: 'Task' }, 'List open tickets of type Task').issue_type).toBe('Task');
    expect(jira({ status: 'open', issue_type: 'Bug' }, 'Which bugs are open?').issue_type).toBe('Bug');
  });

  it('searches for the tickets of the current sprint, and reports on a sprint otherwise', () => {
    expect(jira({ sprint_id: 'current', priority: 'High' }, 'Show high priority tickets in the current sprint')).toEqual({ priority: 'High', current_sprint: true });
    expect(jira({ sprint_id: 'active', priority: 'High', current_sprint: true }, 'High priority tickets in the current sprint')).toEqual({ priority: 'High', current_sprint: true });
    expect(jira({ sprint_id: 'active' }, 'How is the current sprint going?')).toEqual({ sprint_id: 'active' });
    expect(jira({ sprint_id: 'Sprint 2' }, 'Which tickets are left in Sprint 2?')).toEqual({ sprint_id: 'Sprint 2' });
  });

  it('still fills in the user, and leaves other integrations alone', () => {
    expect(jira({ issue_type: 'Task' }, 'Which tasks did I finish?')).toEqual({ person: 'me' });
    expect(fitToQuestion({ issue_type: 'Task' }, 'List tasks', 'notion')).toEqual({ issue_type: 'Task' });
  });
});
