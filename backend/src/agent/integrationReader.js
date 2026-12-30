/**
 * Reads integrations for a chat question: one read-only agent per connected system (ADR-012).
 * The router already chose the systems, so each one's agent is asked directly.
 */
import { ensureLLMReady, getChatModel } from '../llm/index.js';
import {
  getGithubMCPTools, getGoogleMCPTools, getJiraMCPTools, getNotionMCPTools, getSlackMCPTools, initializeMCP, isMCPReady,
} from '../mcp/index.js';
import { recordHandledError } from '../core/safe.js';
import { info } from '../utils/logger.js';
import { getTracerCallbacks } from '../utils/tracer.js';
import { createIntegrationAgents, createIntegrationReadTool, integrationToolName, runWithIntegrationEvidence } from './integrationAgents.js';

/** One agent answers in a model call and a tool call; the rest is room for a repeated call. */
const MAX_AGENT_STEPS = 10;

/** @type {{ agents: Map<string, object>, tools: object[] } | null} */
let reader = null;

/**
 * Connect the integrations and build their agents. Later calls return the same reader.
 * @param {{ llm?: object, toolGroups?: Record<string, object[]> }} [options] test seams
 * @returns {Promise<{ agents: Map<string, object>, tools: object[] }>}
 */
export async function initializeIntegrationReader({ llm, toolGroups } = {}) {
  if (reader) return reader;
  if (!llm) await ensureLLMReady();
  if (!toolGroups && !isMCPReady()) await initializeMCP();
  const groups = toolGroups || {
    jira: getJiraMCPTools(), github: getGithubMCPTools(), notion: getNotionMCPTools(), calendar: getGoogleMCPTools(), slack: getSlackMCPTools(),
  };
  reader = { agents: createIntegrationAgents(groups, { llm: llm || getChatModel() }), tools: Object.values(groups).flat() };
  info('Integration agents ready', { integrations: [...reader.agents.keys()] });
  return reader;
}

export function resetIntegrationReader() {
  reader = null;
}

/**
 * Read one or more systems for one request. Each system's agent decides what to read there.
 * @param {string[]} domains integration domains, at least one
 * @param {string} query
 * @param {{ history?: Array<{ role: string, content: string }>, within?: import('./integrationOptions.js').FoundRecords[], readAll?: boolean }} [options]
 *   history: context only; within: search only these records; readAll: read all of them, without asking the agent
 * @returns {Promise<{ toolsUsed: string[], asks: string[], toolOutputs: string[], focus: import('./integrationOptions.js').FoundRecords[] }>}
 *   asks: what the user must answer first; a system that was not read is reported as failed in
 *   toolOutputs; focus: the records that were found
 * @throws the first agent's error when no agent could run
 */
export async function readIntegrations(domains, query, { history = [], within = [], readAll = false, ...options } = {}) {
  const { agents, tools } = await initializeIntegrationReader();
  const callbacks = getTracerCallbacks(options);
  const messages = [...history, { role: 'user', content: query }];
  const failures = [];
  const readKnown = (question) => runWithIntegrationEvidence(() => createIntegrationReadTool(domains[0], tools).invoke({}), question, within);
  // Without the question, no word of it can turn into a condition.
  let read = readAll ? await readKnown('') : await runWithIntegrationEvidence(() => Promise.all(domains.map(async (domain) => {
    try {
      await agents.get(domain)?.invoke({ messages }, { recursionLimit: MAX_AGENT_STEPS, callbacks });
    } catch (err) {
      failures.push(err);
      recordHandledError(`agent.integrationReader.${domain}`, err);
    }
  })), query, within);
  // Between two steps the records are known, so they are read even when the agent chose nothing.
  if (within.some((records) => records.note) && read.toolsUsed.length + read.asks.length + failures.length === 0) read = await readKnown(query);
  const { outputs, toolsUsed, asks, focus } = read;
  // No agent could run (the model is down): report that error, not a problem with the connections.
  if (toolsUsed.length === 0 && failures.length === domains.length) throw failures[0];
  const missing = domains.filter((domain) => !toolsUsed.includes(integrationToolName(domain)))
    .map((service) => JSON.stringify({ status: 'FAILED', service, message: 'This system was not read.' }));
  return { toolsUsed: [...new Set(toolsUsed)], asks: [...new Set(asks)], toolOutputs: [...outputs, ...missing], focus };
}
