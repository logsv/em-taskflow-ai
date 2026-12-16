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
    expect(JSON.parse(await read.invoke({ jql: 'project = WEB' })).source).toBe('jira_search');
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
    expect(createIntegrationAgents(groups, { llm: mockLlm }).map((a) => a.name))
      .toEqual(['jira_agent', 'github_agent', 'notion_agent', 'calendar_agent', 'slack_agent']);
    expect(createIntegrationAgents({ jira: groups.jira }, { llm: mockLlm }).map((a) => a.name)).toEqual(['jira_agent']);
    expect(createIntegrationReadTool('jira', [])).toBeNull();
  });

  it('lists the signed-in user\'s calendar without a user field the model could fill with a name', async () => {
    const events = fakeTool('get_calendar_events', { calendarId: z.string().default('primary'), user: z.string().optional(), time_window: z.string().default('7d') });
    const read = createIntegrationReadTool('calendar', [events.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('user');
    const out = JSON.parse(await read.invoke({ time_window: '1d', user: 'logsv' }));
    expect(out.args).toEqual({ calendarId: 'primary', time_window: '1d' });
  });

  it('lists upcoming calendar events from time_window, without date fields the model could fill', async () => {
    const events = fakeTool('get_calendar_events', { calendarId: z.string().default('primary'), time_window: z.string().default('7d'), timeMin: z.string().optional(), timeMax: z.string().optional() });
    const read = createIntegrationReadTool('calendar', [events.tool]);
    expect(Object.keys(read.schema.shape)).not.toContain('timeMin');
    expect(Object.keys(read.schema.shape)).not.toContain('timeMax');
    const out = JSON.parse(await read.invoke({ time_window: '14d', timeMin: '2023-01-01T00:00:00Z' }));
    expect(out.args).toEqual({ calendarId: 'primary', time_window: '14d' });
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

    const out = JSON.parse(await read.invoke({ query: 'is:issue is:open', owner: 'acme', issue_number: 7 }));
    expect(out.source).toBe('search_issues');
    expect(out.args).toEqual({ query: 'is:issue is:open' });
    expect(issue.spy).not.toHaveBeenCalled();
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
      runWithIntegrationEvidence(async () => read.invoke({ query: 'is:open label:a' })),
      runWithIntegrationEvidence(async () => read.invoke({ query: 'is:open label:b' })),
    ]);
    expect(a.outputs.length).toBe(1);
    expect(a.outputs[0]).toContain('label:a');
    expect(b.outputs.length).toBe(1);
    expect(b.outputs[0]).toContain('label:b');
    expect(a.result).toBe(a.outputs[0]);

    // Outside a request there is nothing to record into, and the read still works.
    expect(await read.invoke({ query: 'x' })).toContain('"query":"x"');
  });

  it('records the read tool name only when the integration was actually called', async () => {
    const search = fakeTool('search_issues', { query: z.string() });
    const issue = fakeTool('jira_get_issue', { issue_key: z.string() });
    const githubRead = createIntegrationReadTool('github', [search.tool]);
    const jiraRead = createIntegrationReadTool('jira', [issue.tool]);

    const ran = await runWithIntegrationEvidence(async () => githubRead.invoke({ query: 'is:open' }));
    expect(ran.toolsUsed).toEqual(['github_read']);

    const failed = await runWithIntegrationEvidence(async () => {
      const boom = fakeTool('search_issues', { query: z.string() }, async () => { throw new Error('socket hang up'); });
      return createIntegrationReadTool('github', [boom.tool]).invoke({ query: 'x' });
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
    const [agent] = createIntegrationAgents(tools, { llm });
    await agent.invoke({ messages: [new HumanMessage('List open GitHub issues')] });

    const [first] = llm.seen[0];
    expect(first._getType()).toBe('system');
    expect(first.text).toContain('You are the GitHub specialist');
    expect(first.text).toContain('Never invent IDs');
    expect(first.text).toContain('Fill only the fields the request gives you a value for');
    expect(first.text).not.toContain('Pick the one action');
  });
});
