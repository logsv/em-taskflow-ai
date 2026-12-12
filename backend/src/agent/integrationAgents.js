/**
 * Integration worker agents (ADR-012): one supervisor worker per integration (jira, github, notion,
 * calendar, slack), so integration-only plans reach live data.
 *
 * - One tool per agent (ADR-002): `<integration>_read` dispatches to that integration's read tools
 *   by which fields the call fills (an issue key reads one issue, a JQL query searches). There is no
 *   action field: Qwen3 called the action names as tools of their own, and Ollama drops calls to
 *   unknown tools. The allowlist below is explicit, so a new MCP tool (or a write tool such as
 *   slack_post_message / create_calendar_event, which need Temporal approval) is never exposed to
 *   chat by accident.
 * - The supervisor keeps only each worker's last message, so the raw tool outputs are also recorded
 *   in request-scoped storage. executeAgentQuery returns them as evidence for the figure check and
 *   the summary agent.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { createMicroAgent } from './baseAgent.js';
import { integrationAgentPromptTemplate } from './prompts.js';
import { recordHandledError } from '../core/safe.js';

/**
 * Read-only tools each integration worker may call, in the order the model sees them. A call runs the
 * first read whose `when` fields it fills; a `fallback` read runs when it fills none. Search reads come
 * first: listed after the ID reads, the model filled a placeholder ID or a PR state for a search.
 * `use` describes the read to the model by its fields only, never by the tool's name. `fields` limits
 * which of the tool's own fields the model sees (default: all of them).
 */
export const INTEGRATION_READ_TOOLS = {
  jira: {
    label: 'Jira',
    reads: [
      { tool: 'jira_get_issue', when: ['issue_key'], use: 'issue_key to read one issue' },
      // `board_id` stays hidden: the model made one up for every sprint question.
      { tool: 'jira_get_sprint_report', when: ['sprint_id'], fields: ['sprint_id'], use: 'sprint_id for a sprint report' },
      { tool: 'jira_search', when: ['jql'], use: 'jql to search issues' },
    ],
  },
  github: {
    label: 'GitHub',
    reads: [
      { tool: 'search_issues', when: ['query'], use: 'query to search issues and pull requests (open issues: is:issue is:open; open pull requests: is:pr is:open; awaiting review: is:pr is:open review:required)' },
      { tool: 'issue_read', when: ['issue_number'], use: 'issue_number to read one issue' },
      { tool: 'get_dora_events', when: ['time_window'], use: 'time_window for deployment and release events' },
      // `state` stays hidden: for "open issues" the model filled state: open and got pull requests.
      { tool: 'get_pull_requests', fallback: true, fields: [], use: 'lists open pull requests' },
    ],
    note: 'Owner and repo default to the repository configured in Admin → Settings: leave them empty unless the user names another repository.',
  },
  notion: {
    label: 'Notion',
    reads: [
      { tool: 'notion_search', when: ['query'], use: 'query to search pages' },
      { tool: 'notion_get_page', when: ['page_id'], use: 'page_id to read one page' },
      { tool: 'notion_query_database', when: ['database_id'], use: 'database_id to query a database' },
    ],
  },
  calendar: {
    label: 'Google Calendar',
    reads: [
      { tool: 'get_event_details', when: ['eventId'], use: 'eventId to read one event' },
      // `user` stays hidden: it overrides calendarId, and the model filled it with "me" or a name from
      // the chat, which Google answers with 404. calendarId already takes an engineer's email.
      // `timeMin`/`timeMax` stay hidden: the model filled them with dates years in the past; the
      // tool works the dates out from time_window.
      { tool: 'get_calendar_events', fallback: true, fields: ['calendarId', 'time_window', 'max_results'], use: 'lists your upcoming events (time_window; calendarId only for another person\'s email)' },
    ],
  },
  slack: {
    label: 'Slack',
    reads: [
      { tool: 'slack_search_messages', when: ['query'], use: 'query (and optionally channel) to search messages' },
      { tool: 'slack_list_channels', fallback: true, use: 'lists channels' },
    ],
  },
};

export const INTEGRATIONS = Object.keys(INTEGRATION_READ_TOOLS);

export const integrationToolName = (integration) => `${integration}_read`;
export const integrationAgentName = (integration) => `${integration}_agent`;

const evidenceStore = new AsyncLocalStorage();

/**
 * Run `fn` with a fresh evidence list; integration tool outputs produced inside it are collected,
 * with the names of the read tools that actually called the integration.
 * @returns {Promise<{ result: any, outputs: string[], toolsUsed: string[] }>}
 */
export async function runWithIntegrationEvidence(fn) {
  const store = { outputs: [], toolsUsed: [] };
  const result = await evidenceStore.run(store, fn);
  return { result, outputs: store.outputs, toolsUsed: store.toolsUsed };
}

function shapeOf(tool) {
  return tool?.schema?.shape || tool?.schema?._def?.shape?.() || {};
}

const isSet = (v) => v !== undefined && v !== null && v !== '';

/**
 * Build the one read tool for an integration from its loaded MCP tools. Returns null when none of
 * the allowlisted tools is loaded.
 * @param {string} integration
 * @param {Array<{ name: string, description?: string, schema?: any, invoke: Function }>} loadedTools
 */
export function createIntegrationReadTool(integration, loadedTools = []) {
  const spec = INTEGRATION_READ_TOOLS[integration];
  if (!spec) return null;
  const loaded = new Map((Array.isArray(loadedTools) ? loadedTools : []).map((t) => [t?.name, t]));
  const reads = spec.reads.filter((read) => loaded.has(read.tool));
  if (reads.length === 0) return null;

  const fields = {};
  for (const read of reads) {
    for (const [key, fieldSchema] of Object.entries(shapeOf(loaded.get(read.tool)))) {
      if (read.fields && !read.fields.includes(key)) continue;
      if (!fields[key]) fields[key] = fieldSchema.optional();
    }
  }
  const keyed = reads.filter((read) => !read.fallback);
  const fallback = reads.find((read) => read.fallback);
  const sentences = [`Read-only ${spec.label} access.`];
  if (keyed.length) sentences.push(`Fill ${keyed.map((read) => read.use).join(', or ')}.`);
  if (fallback) sentences.push(keyed.length ? `With none of these it ${fallback.use}.` : `It ${fallback.use}.`);
  if (spec.note) sentences.push(spec.note);

  return new DynamicStructuredTool({
    name: integrationToolName(integration),
    description: sentences.join(' '),
    schema: z.object(fields),
    func: async (input) => {
      const given = Object.fromEntries(Object.entries(input || {}).filter(([, v]) => isSet(v)));
      const read = keyed.find((r) => r.when.some((k) => k in given)) || fallback;
      const store = evidenceStore.getStore();
      let text;
      if (!read) {
        const needed = keyed.flatMap((r) => r.when);
        text = JSON.stringify({ status: 'INVALID_INPUT', service: integration, message: `Fill one of ${needed.join(', ')}. Ask the user for it; do not guess.` });
      } else {
        const tool = loaded.get(read.tool);
        const shape = shapeOf(tool);
        const args = Object.fromEntries(Object.entries(given).filter(([k]) => k in shape));
        store?.toolsUsed.push(integrationToolName(integration));
        try {
          const out = await tool.invoke(args);
          text = typeof out === 'string' ? out : JSON.stringify(out);
        } catch (err) {
          recordHandledError(`agent.integrationAgents.${integration}.${read.tool}`, err);
          text = JSON.stringify({ status: 'FAILED', service: integration, action: read.tool, message: String(err?.message || err).slice(0, 300) });
        }
      }
      store?.outputs.push(text);
      return text;
    },
  });
}

/**
 * One worker agent per integration that has at least one allowlisted tool loaded.
 * @param {Record<string, Array<object>>} toolGroups e.g. { jira: [...], github: [...] }
 * @param {object} [options] passed to createMicroAgent (llm)
 */
export function createIntegrationAgents(toolGroups = {}, options = {}) {
  const agents = [];
  for (const integration of INTEGRATIONS) {
    const tool = createIntegrationReadTool(integration, toolGroups[integration]);
    if (!tool) continue;
    agents.push(createMicroAgent({
      name: integrationAgentName(integration),
      defaultTool: tool,
      promptTemplate: integrationAgentPromptTemplate(INTEGRATION_READ_TOOLS[integration].label, tool.name),
      options,
    }));
  }
  return agents;
}
