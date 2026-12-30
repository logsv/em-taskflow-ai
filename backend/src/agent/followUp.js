/**
 * Follow-up questions about the records of the last answer ("which of those are overdue?").
 *
 * The last answer keeps which records its search found (`recordFocus` in its metadata). When the next
 * message is about them, it goes straight to the same integration agents and code keeps the search to
 * those records, all of them. Any other message is planned as usual and the kept records are dropped,
 * because only the previous answer counts.
 */
import { z } from 'zod/v4';
import { llmCall } from '../llm/gateway.js';
import { recordHandledError } from '../core/safe.js';
import { hasKeyword } from '../utils/keywords.js';
import { INTEGRATIONS, INTEGRATION_READ_TOOLS } from './integrationAgents.js';
import { classifyFastPath } from './llmRouter.js';
import { FOLLOW_UP_PROMPT } from './prompts.js';

const FollowUpSchema = z.object({ same_records: z.boolean() });

const POINTS_BACK = /\b(?:those|these|them|ones?)\b|^(?:only|just|what about|how about)\b/i;
/** Without a word that points back, these start a question of their own ("Show all open pull requests"). */
const NAMES_RECORDS = /\b(?:tickets?|issues?|tasks?|bugs?|stories|epics?|pull requests?|prs?|to-?dos?)\b/i;
/** GitHub issues and pull requests have no due date. */
const ASKS_FOR_DUE_DATES = /\b(?:overdue|due|deadlines?)\b/i;

/** The kept records in a few words: "56 Jira records". */
const describe = (focus) => focus.map(({ integration, ids }) => `${ids ? ids.length : 'many'} ${INTEGRATION_READ_TOOLS[integration].label} records`).join(', ');

/**
 * The kept records a message is about, or [] when it is a new question.
 * @param {string} question
 * @param {{ focus?: import('./integrationOptions.js').FoundRecords[]|null, lastQuestion?: string, llm?: typeof llmCall }} last llm: test seam
 */
export async function recordsAskedAbout(question, { focus, lastQuestion = '', llm = llmCall }) {
  if (!focus?.length) return [];
  const text = question.toLowerCase();
  const named = INTEGRATIONS.filter((system) => hasKeyword(text, system));
  // Another system has other records.
  if (named.some((system) => !focus.some((f) => f.integration === system))) return [];
  // Questions of their own, greetings, code and other requests that need no records.
  if (!POINTS_BACK.test(text) && (NAMES_RECORDS.test(text) || classifyFastPath(question))) return [];
  try {
    const { value } = await llm({
      task: 'plan',
      schema: FollowUpSchema,
      maxTokens: 30,
      messages: [
        { role: 'system', content: FOLLOW_UP_PROMPT },
        { role: 'user', content: `Last question: ${lastQuestion}\nLast answer: a list of ${describe(focus)}\nNew message: ${question}` },
      ],
    });
    if (!value.same_records) return [];
  } catch (err) {
    recordHandledError('agent.followUp.recordsAskedAbout', err);
    return [];
  }
  const asked = named.length ? focus.filter((f) => named.includes(f.integration)) : focus;
  const dated = ASKS_FOR_DUE_DATES.test(text) ? asked.filter((f) => f.integration !== 'github') : asked;
  return dated.length ? dated : asked;
}

/** The plan for a follow-up: the systems that hold the records, without asking the planner. */
export const followUpPlan = (records) => ({
  intent_type: 'DOMAIN_WORKFLOW',
  domains: records.map((r) => r.integration),
  must_use_tools: true,
  allow_rag: false,
  confidence: 1,
  reasoning_summary: `Follow-up on ${describe(records)} from the last answer.`,
  plan_source: 'follow_up',
});
