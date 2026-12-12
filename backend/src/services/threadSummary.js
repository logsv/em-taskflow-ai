import databaseService from '../db/postgres.js';
import { llmCall } from '../llm/gateway.js';
import { info } from '../utils/logger.js';

/**
 * Rolling summary of a thread's older turns (chat_threads.summary).
 *
 * Messages that have left the active history window are folded into the summary by the local
 * model, a batch at a time, after the answer has been sent. The summary keeps who and what was
 * discussed and what the user decided, never figures: those are fetched live (ADR-010).
 */

/** Messages that stay verbatim in the prompt; the same window optimizeChatHistory keeps. */
export const ACTIVE_WINDOW_MESSAGES = 8;
/** Fold older messages into the summary once this many are waiting. */
export const SUMMARY_BATCH_MESSAGES = 6;
const MAX_SUMMARY_CHARS = 1200;
const MAX_MESSAGE_CHARS = 600;

const SYSTEM_PROMPT = [
  'You keep a running summary of a conversation between an engineering manager and an assistant.',
  'Rewrite the current summary so it also covers the new turns. Keep: the people, teams, repositories',
  'and topics discussed; decisions or commitments the user stated; questions still open.',
  'Do not include numbers, metrics or scores: they are re-fetched live. Do not invent anything.',
  'Write at most 120 words of plain text, no headings.',
].join(' ');

function turnText(message) {
  const content = String(message?.content || '').replace(/<details>[\s\S]*?<\/details>/gi, '').replace(/\s+/g, ' ').trim();
  return `${message?.role === 'assistant' ? 'Assistant' : 'User'}: ${content.slice(0, MAX_MESSAGE_CHARS)}`;
}

export class ThreadSummaryService {
  constructor({ db = databaseService, llm = llmCall } = {}) {
    this.db = db;
    this.llm = llm;
  }

  /** The thread's summary and the id of the last message it covers. */
  async getSummary(threadId) {
    return this.db.getThreadSummary(threadId);
  }

  /**
   * The saved messages, oldest first, that are outside the active window and not yet summarised.
   * @param {Array<{id: number|string}>} messages the thread's latest messages, oldest first
   * @param {number|null} summarizedThroughId
   */
  pendingMessages(messages = [], summarizedThroughId = null) {
    const older = Array.isArray(messages) ? messages.slice(0, -ACTIVE_WINDOW_MESSAGES) : [];
    return older.filter((m) => m?.id != null && (summarizedThroughId == null || Number(m.id) > Number(summarizedThroughId)));
  }

  /**
   * Fold waiting messages into the thread's summary when a batch is ready.
   * Throws on model or database failure; callers run it with `background()` so it is logged.
   * @returns {Promise<{summary: string, summarizedThroughId: number}|null>} null when nothing was written
   */
  async updateRollingSummary(threadId, messages = []) {
    if (!threadId) return null;
    const current = await this.db.getThreadSummary(threadId);
    const pending = this.pendingMessages(messages, current.summarizedThroughId);
    if (pending.length < SUMMARY_BATCH_MESSAGES) return null;

    const { content } = await this.llm({
      task: 'summarize',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: `Current summary:\n${current.summary || '(none yet)'}\n\nNew turns:\n${pending.map(turnText).join('\n')}` },
      ],
      maxTokens: 300,
    });
    const summary = String(content || '').trim().slice(0, MAX_SUMMARY_CHARS);
    if (!summary) return null;

    const throughId = Number(pending[pending.length - 1].id);
    const saved = await this.db.saveThreadSummary(threadId, summary, throughId, current.summarizedThroughId);
    if (!saved) return null; // another instance summarised these turns first
    info('Thread rolling summary updated', { threadId, summarizedThroughId: throughId, folded: pending.length });
    return { summary, summarizedThroughId: throughId };
  }
}

const threadSummaryService = new ThreadSummaryService();
export default threadSummaryService;
