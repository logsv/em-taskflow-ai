/**
 * Second look at a request the integration agent did not act on (it read nothing): the model restates
 * it using the conversation, so "give the link" can be carried out, or says what to ask the user.
 */
import { z } from 'zod/v4';
import { llmCall } from '../llm/gateway.js';
import { recordHandledError } from '../core/safe.js';
import { UNDERSTAND_REQUEST_PROMPT } from './prompts.js';

const RequestSchema = z.object({ last_topic: z.string(), request: z.string().min(1), clear: z.boolean(), question: z.string().min(1) });

/**
 * @param {string} query
 * @param {string} threadContext from threadContextFor
 * @param {{ llm?: typeof llmCall }} [options] llm: test seam; specs without one make no model call
 * @returns {Promise<{ request: string, clear: boolean, question: string }|null>} null when the model cannot be used
 */
export async function understandRequest(query, threadContext, { llm } = {}) {
  const callLlm = llm || (process.env.NODE_ENV === 'test' ? null : llmCall);
  if (!callLlm) return null;
  try {
    const { value } = await callLlm({
      task: 'plan',
      schema: RequestSchema,
      maxTokens: 250,
      messages: [
        { role: 'system', content: UNDERSTAND_REQUEST_PROMPT },
        { role: 'user', content: [threadContext, `Request: ${query}`].filter(Boolean).join('\n\n') },
      ],
    });
    return value;
  } catch (err) {
    recordHandledError('agent.understandRequest', err);
    return null;
  }
}
