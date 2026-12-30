/**
 * Questions that need the result of one system to ask the next: "find the blocked tickets, then check
 * whether their pull requests are stuck" (ADR-018).
 *
 * One model call splits the question into steps, one connected system each. Code then asks those
 * systems' own read-only agents in that order and carries the ticket keys from one to the next, so the
 * model never copies them. A step that fails, or finds nothing to go on with, ends the run, and the
 * answer names the steps that were not reached.
 */
import { z } from 'zod/v4';
import { llmCall } from '../llm/gateway.js';
import { recordHandledError } from '../core/safe.js';
import { ticketKeys } from '../utils/ticketKeys.js';
import { INTEGRATION_READ_TOOLS, NO_DATA } from './integrationAgents.js';
import { readIntegrations } from './integrationReader.js';
import { asksForAnalysis } from './llmRouter.js';
import { knownRecordsContext, STEPS_PROMPT, stepContext } from './prompts.js';

export const MAX_STEPS = 4;

/** What a question calls the records of each system. */
const SYSTEM_WORDS = {
  jira: /\b(?:jira|tickets?)\b/i,
  github: /\b(?:github|pull requests?|prs?)\b/i,
  notion: /\bnotion\b/i,
  calendar: /\b(?:calendar|meetings?)\b/i,
  slack: /\bslack\b/i,
};
/** Words that make one part of a question depend on another. "My tickets and my pull requests" has none. */
const LINK_WORDS = /\b(?:then|their|its|it|them|those|whether|which of|whose|linked|belongs?|behind|related|have|has)\b/i;
/** Writing and sending belong to other tools. */
const ASKS_TO_WRITE = /\b(?:draft|write|post|send|create|remind|nudge|schedule|summar\w+|format)\b/i;

/**
 * A step that asks something about the records already found ("check whether they are stuck", "tell me
 * who opened them") needs all of them. The model takes such words for a filter and hides the rest.
 */
const ASKS_ABOUT_ALL = /^(?!.*\bwhich\b).*\b(?:whether|who|(?:status|state) of)\b/i;

/** The systems a multi-step question names, or [] for any other question. */
export function systemsInSteps(question) {
  const named = Object.keys(SYSTEM_WORDS).filter((system) => SYSTEM_WORDS[system].test(question));
  return named.length > 1 && LINK_WORDS.test(question) && !ASKS_TO_WRITE.test(question) && !asksForAnalysis(question) ? named : [];
}

const stepsSchema = (systems) => z.object({
  steps: z.array(z.object({ system: z.enum(systems), request: z.string().min(1).max(300) })).min(2).max(MAX_STEPS),
});

/**
 * The plan for a multi-step question, or null when it is not one or the model gives no usable steps.
 * @param {string} question
 * @param {{ llm?: typeof llmCall }} [options] llm: test seam
 */
export async function planSteps(question, { llm = llmCall } = {}) {
  const systems = systemsInSteps(question);
  if (systems.length === 0) return null;
  try {
    const { value } = await llm({
      task: 'plan',
      schema: stepsSchema(systems),
      maxTokens: 300,
      messages: [
        { role: 'system', content: STEPS_PROMPT },
        { role: 'user', content: `Systems: ${systems.join(', ')}\nQuestion: ${question}` },
      ],
    });
    // Two steps in a row in one system are one search.
    const steps = value.steps.filter((step, i) => step.system !== value.steps[i - 1]?.system);
    if (steps.length < 2) return null;
    return {
      intent_type: 'DOMAIN_WORKFLOW',
      domains: [...new Set(steps.map((s) => s.system))],
      steps,
      must_use_tools: true,
      allow_rag: false,
      confidence: 1,
      reasoning_summary: `Steps: ${steps.map((s) => `${s.system}: ${s.request}`).join(' → ')}`.slice(0, 300),
      plan_source: 'steps',
    };
  } catch (err) {
    recordHandledError('agent.steps.planSteps', err);
    return null;
  }
}

/** The records a step may look at: those with a ticket key from the step before. Null when the systems are not linked by keys. */
function linkedRecords(system, keys) {
  if (system === 'jira') {
    return { integration: 'jira', tool: 'jira_search', args: { jql: `key in (${keys.join(', ')})`, max_results: 50 }, ids: keys, note: `Only the ${keys.length} tickets named in the step before.` };
  }
  if (system === 'github') {
    return { integration: 'github', tool: 'search_issues', args: { query: 'is:pr' }, mentions: keys, note: `Only pull requests that name one of the ${keys.length} tickets in their title or description.` };
  }
  return null;
}

/** Ticket keys in what a step read: all records that were found, not only the ones listed. */
const keysIn = ({ focus, toolOutputs }) => ticketKeys(...focus.flatMap((f) => (f.integration === 'jira' ? f.ids || [] : f.ticketKeys || [])), ...(focus.length ? [] : toolOutputs));

/** Why a step gave nothing, or null. */
function failureOf({ toolsUsed, asks, toolOutputs }) {
  if (asks.length > 0) return asks[0];
  const failed = toolOutputs.map((o) => JSON.parse(o)).find((data) => NO_DATA.has(data.status));
  if (failed) return failed.message;
  return toolsUsed.length > 0 ? null : 'nothing was read';
}

const labelOf = (system) => INTEGRATION_READ_TOOLS[system].label;

/**
 * Ask the systems one after the other. The result has the shape of readIntegrations.
 * @param {Array<{ system: string, request: string }>} steps
 * @param {string} question the whole question
 * @param {Record<string, any>} [options] as for readIntegrations
 * @param {{ read?: typeof readIntegrations }} [deps] read: test seam
 */
export async function runSteps(steps, question, options = {}, { read = readIntegrations } = {}) {
  const done = { toolsUsed: [], asks: [], toolOutputs: [], focus: [] };
  let previous = null;
  let stopped = null;
  for (const { system, request } of steps) {
    if (!stopped && previous) {
      const linksByKey = ['jira', 'github'].includes(system);
      previous.keys = linksByKey ? keysIn(previous) : [];
      if (linksByKey && previous.keys.length === 0) stopped = `${labelOf(previous.system)} gave no Jira ticket to go on with`;
    }
    if (stopped) {
      done.toolOutputs.push(JSON.stringify({ status: 'NOT_REACHED', service: system, message: `${labelOf(system)} was not checked: ${stopped}` }));
      continue;
    }
    const linked = previous && linkedRecords(system, previous.keys);
    const result = await read([system], request, {
      ...options,
      history: [{ role: 'system', content: linked ? knownRecordsContext(`the ${labelOf(system)} records of ${previous.keys.length} tickets that are already found`) : stepContext(question, previous?.toolOutputs.join('\n')) }],
      within: linked ? [linked] : [],
      readAll: Boolean(linked) && ASKS_ABOUT_ALL.test(request),
    });
    done.toolsUsed.push(...result.toolsUsed);
    done.asks.push(...result.asks);
    done.toolOutputs.push(...result.toolOutputs);
    done.focus.push(...result.focus);
    const failure = failureOf(result);
    if (failure) stopped = `the ${labelOf(system)} step failed (${failure.replace(/\.$/, '')})`;
    previous = { ...result, system };
  }
  return { ...done, toolsUsed: [...new Set(done.toolsUsed)] };
}
