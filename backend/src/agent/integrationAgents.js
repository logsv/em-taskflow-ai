/**
 * Integration worker agents (ADR-012): one supervisor worker per integration (jira, github, notion,
 * calendar, slack), so integration-only plans reach live data.
 *
 * - One tool per agent (ADR-002): `<integration>_read` dispatches to that integration's read tools
 *   through an `action` field. The allowlist below is explicit, so a new MCP tool (or a write tool
 *   such as slack_post_message / create_calendar_event, which need Temporal approval) is never
 *   exposed to chat by accident.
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

/** Read-only tools each integration worker may call, and fields that must come from the request. */
export const INTEGRATION_READ_TOOLS = {
  jira: { label: 'Jira', tools: ['jira_search', 'jira_get_issue', 'jira_get_sprint_report'], required: { jira_get_issue: ['issue_key'] } },
  github: { label: 'GitHub', tools: ['search_issues', 'issue_read', 'get_pull_requests', 'get_dora_events'] },
  notion: { label: 'Notion', tools: ['notion_search', 'notion_get_page', 'notion_query_database'], required: { notion_search: ['query'] } },
  calendar: { label: 'Google Calendar', tools: ['get_calendar_events', 'get_event_details'] },
  slack: { label: 'Slack', tools: ['slack_search_messages', 'slack_list_channels'] },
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
  const byName = new Map((Array.isArray(loadedTools) ? loadedTools : []).filter((t) => spec.tools.includes(t?.name)).map((t) => [t.name, t]));
  const actions = spec.tools.filter((name) => byName.has(name));
  if (actions.length === 0) return null;

  const fields = {};
  const usage = [];
  for (const name of actions) {
    const shape = shapeOf(byName.get(name));
    for (const [key, fieldSchema] of Object.entries(shape)) {
      if (!fields[key]) fields[key] = fieldSchema.optional();
    }
    const keys = Object.keys(shape);
    usage.push(`- ${name}: ${byName.get(name).description || ''}${keys.length ? ` Fields: ${keys.join(', ')}.` : ''}`);
  }

  return new DynamicStructuredTool({
    name: integrationToolName(integration),
    description: `Read-only ${spec.label} access. Choose one action and fill only the fields it uses:\n${usage.join('\n')}`,
    schema: z.object({
      action: z.enum(actions).describe(`Which ${spec.label} read to run`),
      ...fields,
    }),
    func: async (input) => {
      const { action, ...rest } = input || {};
      const tool = byName.get(action);
      const shape = shapeOf(tool);
      const args = Object.fromEntries(Object.entries(rest).filter(([k, v]) => k in shape && isSet(v)));
      const missing = (spec.required?.[action] || []).filter((k) => !isSet(args[k]));

      const store = evidenceStore.getStore();
      let text;
      if (missing.length > 0) {
        text = JSON.stringify({ status: 'INVALID_INPUT', service: integration, action, message: `Missing ${missing.join(', ')} for ${action}. Ask the user for it; do not guess.` });
      } else {
        store?.toolsUsed.push(integrationToolName(integration));
        try {
          const out = await tool.invoke(args);
          text = typeof out === 'string' ? out : JSON.stringify(out);
        } catch (err) {
          recordHandledError(`agent.integrationAgents.${integration}.${action}`, err);
          text = JSON.stringify({ status: 'FAILED', service: integration, action, message: String(err?.message || err).slice(0, 300) });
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
