/**
 * Integration worker agents (ADR-012): one agent per integration (jira, github, notion, calendar,
 * slack), so integration-only plans reach live data.
 *
 * - One tool per agent (ADR-002): `<integration>_read` dispatches to that integration's read tools
 *   by which fields the call fills (an issue key reads one issue, a JQL query searches). There is no
 *   action field: Qwen3 called the action names as tools of their own, and Ollama drops calls to
 *   unknown tools. The allowlist below is explicit, so a new MCP tool (or a write tool such as
 *   slack_post_message / create_calendar_event, which need Temporal approval) is never exposed to
 *   chat by accident.
 * - The raw tool outputs are recorded in request-scoped storage. readIntegrations returns them as
 *   evidence for the figure check and the summary agent.
 */
import { describeWorkItems, onlyWorkItems, workItemsIn } from './workItems.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { createMicroAgent } from './baseAgent.js';
import { integrationAgentPrompt } from './prompts.js';
import { SEARCH_OPTIONS, buildWithin, canNarrow, fitToQuestion } from './integrationOptions.js';
import { recordHandledError } from '../core/safe.js';

/**
 * Read-only tools each integration worker may call, in the order the model sees them. A call runs the
 * first read whose `when` fields it fills; a `fallback` read runs when it fills none. A read with
 * `options` shows the model those choices instead of the tool's own fields, and code builds the call
 * from them (integrationOptions.js).
 * `use` describes the read to the model by its fields only, never by the tool's name. `fields` limits
 * which of the tool's own fields the model sees (default: all of them).
 */
export const INTEGRATION_READ_TOOLS = {
  jira: {
    label: 'Jira',
    reads: [
      { tool: 'jira_get_issue', when: ['issue_key'], use: 'issue_key to read one issue' },
      // `board_id` stays hidden: the model made one up for every sprint question.
      { tool: 'jira_get_sprint_report', when: ['sprint_id'], fields: ['sprint_id'], use: 'sprint_id to see how a sprint is going: its progress, dates and points' },
      { tool: 'jira_search', options: SEARCH_OPTIONS.jira, use: 'the search fields that fit the request to find tickets' },
    ],
  },
  github: {
    label: 'GitHub',
    reads: [
      { tool: 'issue_read', when: ['issue_number'], use: 'issue_number to read one issue' },
      { tool: 'search_issues', options: SEARCH_OPTIONS.github, use: 'type and the other search fields that fit the request to find issues, pull requests, releases or deployments' },
      // Reached through type: release or deployment. With its own time field, the model used that for searches.
      { tool: 'get_dora_events', viaOptions: true },
      { tool: 'get_pull_requests', fallback: true, fields: [], use: 'lists open pull requests' },
    ],
    note: 'Owner and repo default to the repository configured in Admin → Settings: leave them empty unless the user names another repository.',
  },
  notion: {
    label: 'Notion',
    reads: [
      { tool: 'notion_get_page', when: ['page_id'], use: 'page_id to read one page' },
      { tool: 'notion_query_database', when: ['database_id'], use: 'database_id to query a database' },
      { tool: 'notion_search', options: SEARCH_OPTIONS.notion, use: 'text to find pages or databases, or tasks with overdue, due_within_days or person to list open tasks' },
      { tool: 'notion_list_tasks', viaOptions: true },
    ],
  },
  calendar: {
    label: 'Google Calendar',
    reads: [
      { tool: 'get_event_details', when: ['eventId'], fields: ['eventId'], use: 'eventId to read one event' },
      // The model never fills a calendar ID or dates: it wrote names Google answers with 404, and
      // dates years in the past. It picks a period and a person; code looks both up.
      { tool: 'get_calendar_events', fallback: true, options: SEARCH_OPTIONS.calendar, use: 'lists events for the chosen period (default the next 7 days)' },
    ],
  },
  slack: {
    label: 'Slack',
    reads: [
      { tool: 'slack_search_messages', options: SEARCH_OPTIONS.slack, use: 'text, channel or within_days to find messages' },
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
 * with the names of the read tools that actually called the integration. `question` is the user's.
 * `asks` holds what the user must answer first, e.g. which person is meant. With `within`, searches
 * are kept to those records of the last answer; `focus` are the records found this time.
 * @param {() => Promise<any>} fn
 * @param {string} [question]
 * @param {import('./integrationOptions.js').FoundRecords[]} [within]
 * @returns {Promise<{ result: any, outputs: string[], toolsUsed: string[], asks: string[], focus: import('./integrationOptions.js').FoundRecords[] }>}
 */
export async function runWithIntegrationEvidence(fn, question = '', within = []) {
  const store = { outputs: [], toolsUsed: [], asks: [], focus: [], question, within };
  const result = await evidenceStore.run(store, fn);
  return { result, outputs: store.outputs, toolsUsed: store.toolsUsed, asks: store.asks, focus: store.focus };
}

/**
 * Takes the record IDs out of a tool's output, for the next question; the model never sees them.
 * @returns {string} the output for the model and the answer
 */
function keepFound(store, output, { applied, ...found }, last) {
  if (!store || !canNarrow(found.tool)) return output;
  const { record_ids: ids, ticket_keys: ticketKeys, ...data } = JSON.parse(output);
  if (NO_DATA.has(data.status)) return output;
  // When none match, the next "those" still means the records asked about.
  store.focus.push(last && !last.note && ids?.length === 0 ? last : { ...found, ...(ids ? { ids } : {}), ...(ticketKeys ? { ticketKeys } : {}) });
  const outOf = last?.note || (last?.ids && (applied
    ? `${data.total ?? data.total_count} of the ${last.ids.length} records from the last answer match (${applied}).`
    : `These are all ${last.ids.length} records from the last answer: no condition was applied.`));
  return JSON.stringify(outOf ? { ...data, note: [data.note, outOf].filter(Boolean).join(' ') } : data);
}

function shapeOf(tool) {
  return tool?.schema?.shape || tool?.schema?._def?.shape?.() || {};
}

/** Filling any of these fields selects the read. */
const whenFields = (read) => read.when || Object.keys(read.options?.shape || {});

/** Statuses of a read that failed. */
export const NO_DATA = new Set(['UNAVAILABLE', 'FAILED']);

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
  for (const read of reads.filter((r) => !r.viaOptions)) {
    for (const [key, fieldSchema] of Object.entries(read.options?.shape || shapeOf(loaded.get(read.tool)))) {
      if (read.fields && !read.fields.includes(key)) continue;
      if (!fields[key]) fields[key] = fieldSchema.optional();
    }
  }
  const keyed = reads.filter((read) => !read.fallback && !read.viaOptions);
  const fallback = reads.find((read) => read.fallback);
  const sentences = [`Read-only ${spec.label} access.`];
  if (keyed.length) sentences.push(`Fill ${keyed.map((read) => read.use).join(', or ')}.`);
  if (fallback) sentences.push(keyed.length ? `With none of these it ${fallback.use}.` : `It ${fallback.use}.`);
  if (spec.note) sentences.push(spec.note);

  return new DynamicStructuredTool({
    name: integrationToolName(integration),
    description: sentences.join(' '),
    schema: z.object(fields),
    // The worker stops after its read: the summary agent writes the answer from the raw data, so the
    // model retelling it first only cost time (about a minute for a list of tickets).
    returnDirect: true,
    func: async (input) => {
      const store = evidenceStore.getStore();
      const filled = Object.fromEntries(Object.entries(input || {}).filter(([, v]) => isSet(v)));
      const given = 'person' in fields ? fitToQuestion(filled, store?.question, integration) : filled;
      const last = store?.within.find((records) => records.integration === integration);
      const byField = keyed.find((r) => whenFields(r).some((k) => k in given));
      // A follow-up may choose no option at all ("list them again") or open one record. A step has its
      // records already: the model sometimes makes up the number of one.
      const within = last && (last.note || !byField || byField.options) ? last : null;
      const read = within ? reads.find((r) => r.tool === within.tool) : byField || fallback;
      let text;
      if (!read) {
        const needed = keyed.flatMap(whenFields);
        text = JSON.stringify({ status: 'INVALID_INPUT', service: integration, message: `Fill one of ${needed.join(', ')}. Ask the user for it; do not guess.` });
      } else {
        const shape = shapeOf(loaded.get(read.tool));
        try {
          const built = within ? await buildWithin(within, given) : read.options ? await read.options.build(given) : { args: Object.fromEntries(Object.entries(given).filter(([k]) => k in shape)) };
          if (built.ask) {
            store?.asks.push(built.ask);
            text = JSON.stringify({ status: 'INVALID_INPUT', service: integration, message: built.ask });
          } else {
            store?.toolsUsed.push(integrationToolName(integration));
            const target = built.tool ? reads.find((r) => r.tool === built.tool) : read;
            if (!target) throw new Error(`${built.tool} is not available`);
            const out = await loaded.get(target.tool).invoke(built.args);
            text = keepFound(store, typeof out === 'string' ? out : JSON.stringify(out), { integration, tool: target.tool, args: built.args, applied: built.applied }, within);
          }
        } catch (err) {
          recordHandledError(`agent.integrationAgents.${integration}.${read.tool}`, err);
          text = JSON.stringify({ status: 'FAILED', service: integration, action: read.tool, message: String(err?.message || err).slice(0, 300) });
        }
      }
      store?.outputs.push(text);
      // The summary agent lists the records from the evidence; the agent only needs to know what was found.
      return store && onlyWorkItems([text]) ? describeWorkItems(workItemsIn([text])) : text;
    },
  });
}

/**
 * One agent per integration that has at least one allowlisted tool loaded.
 * @param {Record<string, Array<object>>} toolGroups e.g. { jira: [...], github: [...] }
 * @param {{ llm?: object }} [options]
 * @returns {Map<string, object>} agent by integration
 */
export function createIntegrationAgents(toolGroups = {}, { llm } = {}) {
  const agents = new Map();
  for (const integration of INTEGRATIONS) {
    const tool = createIntegrationReadTool(integration, toolGroups[integration]);
    if (!tool) continue;
    agents.set(integration, createMicroAgent({
      name: integrationAgentName(integration),
      tool,
      systemPrompt: integrationAgentPrompt(INTEGRATION_READ_TOOLS[integration].label, tool.name),
      llm,
    }));
  }
  return agents;
}
