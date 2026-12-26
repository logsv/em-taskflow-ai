import axios from 'axios';
import { getSlackTools, testSlackConnection, closeSlackMcp } from '../../src/mcp/slack.js';
import settingsService from '../../src/services/settingsService.js';
import { sprintRetroTool } from '../../src/agent/retroAgent.js';
import { sbiFeedbackTool } from '../../src/agent/sbiAgent.js';
import { getMCPToolGroups, getMCPToolsByServer } from '../../src/mcp/index.js';

const RETRO_ID = 'C0123456789';

/** Answers like Slack: channel pages from conversations.list, and messages only for a channel ID. */
function slackAnswers({ pages = [[{ id: RETRO_ID, name: 'engineering-retro' }]], messages = [], historyError = null }) {
  axios.get = jasmine.createSpy('axios.get').and.callFake(async (url, { params = {} } = {}) => {
    if (url.endsWith('conversations.list')) {
      const page = Number(params.cursor || 0);
      return { data: { ok: true, channels: pages[page], response_metadata: { next_cursor: page + 1 < pages.length ? String(page + 1) : '' } } };
    }
    if (historyError) return { data: { ok: false, ...historyError } };
    return { data: params.channel === RETRO_ID ? { ok: true, messages } : { ok: false, error: 'channel_not_found' } };
  });
}

describe('Slack MCP Tool Integration & Agent Harness Specs', () => {
  let originalPost;
  let originalGet;

  beforeEach(() => {
    originalPost = axios.post;
    originalGet = axios.get;
  });

  afterEach(async () => {
    axios.post = originalPost;
    axios.get = originalGet;
    await closeSlackMcp();
  });

  describe('1. Slack Tool Definitions & Server Lookups', () => {
    it('should create and export 3 Slack MCP tools with correct names and schemas', async () => {
      const tools = await getSlackTools();
      expect(Array.isArray(tools)).toBe(true);
      expect(tools.length).toBe(3);

      const toolNames = tools.map((t) => t.name);
      expect(toolNames).toContain('slack_search_messages');
      expect(toolNames).toContain('slack_post_message');
      expect(toolNames).toContain('slack_list_channels');
    });

    it('should include slack in getMCPToolGroups and getMCPToolsByServer', () => {
      const groups = getMCPToolGroups();
      expect(groups.slackTools).toBeDefined();

      const serverTools = getMCPToolsByServer('slack');
      expect(Array.isArray(serverTools)).toBe(true);
    });
  });

  describe('2. testSlackConnection', () => {
    it('should return error when no bot token is provided', async () => {
      const res = await testSlackConnection({ botToken: '' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('No Slack Bot Token');
    });

    it('should return success when Slack auth.test succeeds', async () => {
      axios.post = jasmine.createSpy('axios.post').and.returnValue(
        Promise.resolve({
          data: {
            ok: true,
            team: 'Acme Engineering',
            user: 'taskflow_bot',
            bot_id: 'B12345',
          },
        })
      );
      axios.get = jasmine.createSpy('axios.get').and.returnValue(
        Promise.resolve({
          data: {
            ok: true,
            channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'engineering-retro' }],
          },
        })
      );

      const res = await testSlackConnection({ botToken: 'xoxb-test-valid-token' });
      expect(res.success).toBe(true);
      expect(res.team).toBe('Acme Engineering');
      expect(res.user).toBe('taskflow_bot');
      expect(res.channels_count).toBe(2);
      expect(res.message).toContain("Connected to Slack Workspace 'Acme Engineering'");
    });

    it('should return failure when Slack auth.test fails with invalid_auth', async () => {
      axios.post = jasmine.createSpy('axios.post').and.returnValue(
        Promise.resolve({
          data: {
            ok: false,
            error: 'invalid_auth',
          },
        })
      );

      const res = await testSlackConnection({ botToken: 'xoxb-invalid-token' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('Slack Authentication Error: invalid_auth');
    });

    it('should handle network timeout gracefully', async () => {
      axios.post = jasmine.createSpy('axios.post').and.returnValue(
        Promise.reject(new Error('timeout of 4500ms exceeded'))
      );

      const res = await testSlackConnection({ botToken: 'xoxb-timeout-token' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('Failed to connect to Slack API');
    });
  });

  describe('3. Slack Tool Execution', () => {
    it('slack_search_messages should return UNAVAILABLE if token unconfigured', async () => {
      const tools = await getSlackTools();
      const searchTool = tools.find((t) => t.name === 'slack_search_messages');
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: '' } } });

      const raw = await searchTool.invoke({ query: 'retro' });
      const parsed = JSON.parse(raw);
      expect(parsed.status).toBe('UNAVAILABLE');
      expect(parsed.reason).toBe('SLACK_BOT_TOKEN_NOT_CONFIGURED');
    });

    it('slack_search_messages should return filtered messages when token is present', async () => {
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-mock-token' } } });
      slackAnswers({
        messages: [
          { user: 'alex.williams', text: 'Great sprint velocity and retro discussion on CI', ts: '1700000001' },
          { user: 'sarah.chen', text: 'Unrelated message', ts: '1700000002' },
        ],
      });

      const tools = await getSlackTools();
      const searchTool = tools.find((t) => t.name === 'slack_search_messages');
      const raw = await searchTool.invoke({ query: 'retro', channel: '#engineering-retro' });
      const parsed = JSON.parse(raw);

      expect(parsed.status).toBe('SUCCESS');
      expect(parsed.total).toBe(1);
      expect(parsed.messages[0].user).toBe('alex.williams');
      expect(parsed.messages[0].text).toContain('retro discussion');
    });

    describe('slack_search_messages channel lookup', () => {
      const search = async (args) => {
        spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-mock-token' } } });
        const tool = (await getSlackTools()).find((t) => t.name === 'slack_search_messages');
        return JSON.parse(await tool.invoke(args));
      };
      const calls = (method) => axios.get.calls.allArgs().filter(([url]) => url.endsWith(method));

      it('reads a channel given by name through its ID, on any page of the channel list', async () => {
        slackAnswers({ pages: [[{ id: 'C0000000001', name: 'general' }], [{ id: RETRO_ID, name: 'engineering-retro' }]], messages: [{ user: 'U1', text: 'hi', ts: '1' }] });
        expect((await search({ channel: '#engineering-retro', oldest: '1700000000' })).total).toBe(1);
        expect(calls('conversations.list').length).toBe(2);
        expect(calls('conversations.history')[0][1].params).toEqual({ channel: RETRO_ID, limit: 10, oldest: '1700000000' });
      });

      it('uses a channel ID as given', async () => {
        slackAnswers({ messages: [] });
        expect((await search({ channel: RETRO_ID })).status).toBe('SUCCESS');
        expect(calls('conversations.list').length).toBe(0);
      });

      it('says the channel does not exist instead of blaming the token', async () => {
        slackAnswers({});
        const res = await search({ channel: '#nope' });
        expect([res.status, res.reason]).toEqual(['UNAVAILABLE', 'CHANNEL_NOT_FOUND']);
        expect(res.message).toContain('#nope');
        expect(calls('conversations.history').length).toBe(0);
      });

      [
        ['not_in_channel', 'NOT_IN_CHANNEL', 'not a member of #engineering-retro'],
        ['missing_scope', 'MISSING_SCOPE', 'channels:history'],
        ['ratelimited', 'SLACK_API_ERROR', 'ratelimited'],
      ].forEach(([error, reason, text]) => {
        it(`reports Slack's ${error}`, async () => {
          slackAnswers({ historyError: { error, needed: 'channels:history' } });
          const res = await search({ channel: '#engineering-retro' });
          expect(res.reason).toBe(reason);
          expect(res.message).toContain(text);
        });
      });
    });

    it('slack_post_message should return PENDING_HUMAN_APPROVAL when not approved by human', async () => {
      const tools = await getSlackTools();
      const postTool = tools.find((t) => t.name === 'slack_post_message');

      const raw = await postTool.invoke({ message: 'Action item: fix tests', channel: '#engineering-retro' });
      const parsed = JSON.parse(raw);
      expect(parsed.status).toBe('PENDING_HUMAN_APPROVAL');
      expect(parsed.target_channel).toBe('#engineering-retro');
      expect(parsed.workflowId).toBeDefined();
      expect(parsed.requires_approval).toBe(true);
    });

    it('slack_post_message ignores a model-supplied approval flag and never posts directly', async () => {
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-mock-token' } } });
      axios.post = jasmine.createSpy('axios.post').and.returnValue(Promise.resolve({ data: { ok: true, ts: '1' } }));
      const tools = await getSlackTools();
      const postTool = tools.find((t) => t.name === 'slack_post_message');
      expect(Object.keys(postTool.schema.shape)).not.toContain('approved_by_human');
      const raw = await postTool.invoke({ message: 'x', channel: '#eng', approved_by_human: true });
      const parsed = JSON.parse(raw);
      expect(['PENDING_HUMAN_APPROVAL', 'NOT_POSTED']).toContain(parsed.status);
      expect(axios.post.calls.allArgs().some((a) => String(a[0]).includes('chat.postMessage'))).toBeFalse();    });

    it('slack_list_channels should list accessible channels', async () => {
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-mock-token' } } });
      axios.get = jasmine.createSpy('axios.get').and.returnValue(
        Promise.resolve({
          data: {
            ok: true,
            channels: [
              { id: 'C100', name: 'engineering-retro', is_private: false, num_members: 14 },
              { id: 'C200', name: 'deployments', is_private: false, num_members: 22 },
            ],
          },
        })
      );

      const tools = await getSlackTools();
      const listTool = tools.find((t) => t.name === 'slack_list_channels');
      const raw = await listTool.invoke({ limit: 10 });
      const parsed = JSON.parse(raw);

      expect(parsed.status).toBe('SUCCESS');
      expect(parsed.total).toBe(2);
      expect(parsed.channels[0].name).toBe('engineering-retro');
    });
  });

  describe('4. Domain Agent Integration with Slack', () => {
    it('sprintRetroTool should execute with slack source and post_to_slack option', async () => {
      const res = await sprintRetroTool.invoke({
        sprint_name: 'Sprint 42',
        sources: ['default', 'slack'],
        retro_notes: '- CI pipeline was flaky all week\n- Great pairing on the release',
        post_to_slack: true,
        slack_channel: '#engineering-retro',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.what_went_well).toBeDefined();
      expect(res.data.extracted_action_items).toBeDefined();
      expect(res.data.extracted_action_items.length).toBeGreaterThan(0);
      expect(res.data.slack_post_status).toBeDefined();
    });

    it('sbiFeedbackTool should execute with slack source', async () => {
      const res = await sbiFeedbackTool.invoke({
        engineer_id: 'eng_alex',
        sources: ['default', 'slack'],
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.structured_feedback).toBeDefined();
      expect(res.data.talking_script).toBeDefined();
    });
  });
});

describe('SlackClient.postMessage without a token', () => {
  beforeEach(() => { spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: {} } }); });

  it('reports the message as not sent instead of a simulated delivery', async () => {
    const { slackClient } = await import('../../src/integrations/clients/SlackClient.js');
    const res = await slackClient.postMessage('#eng', 'hello', { botToken: '' });
    expect(res).toEqual(jasmine.objectContaining({ ok: false, status: 'UNAVAILABLE', reason: 'SLACK_NOT_CONFIGURED' }));
    expect(res.ts).toBeUndefined();
    expect(res.simulated).toBeUndefined();
  });
});
