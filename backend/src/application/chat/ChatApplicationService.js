import agentService from '../../services/agentService.js';
import threadRepository from '../../persistence/thread/ThreadRepository.js';
import messageRepository from '../../persistence/message/MessageRepository.js';

import preRouterRewriter from '../../services/preRouterRewriter.js';
import episodicMemoryService from '../../services/episodicMemory.js';
import sessionFactMatrixService, { SessionFactMatrixService } from '../../services/sessionFactMatrix.js';
import { attachmentsToSave, latestThreadAttachment, pastedAttachmentName, withoutPastedDocument } from '../../services/documentFollowUp.js';
import threadSummaryService, { ThreadSummaryService, ACTIVE_WINDOW_MESSAGES } from '../../services/threadSummary.js';
import { estimateTokens } from '../../services/threadContext.js';
import { DEFAULT_CHAT_CONTEXT_TOKENS } from '../../llm/models.js';
import { warn } from '../../utils/logger.js';
import { swallow, background } from '../../core/safe.js';

export { estimateTokens };

/** Share of the model's context window the chat history may use; the rest is for the system
 * prompt, tool evidence and the answer. */
export const HISTORY_TOKEN_BUDGET = Math.floor(DEFAULT_CHAT_CONTEXT_TOKENS * 0.25);

/**
 * Request body for the Python service's POST /api/v1/eval/shadow-evaluate.
 * Field names must match ShadowEvalRequest in services/python-ai-service/app/api/rest_router.py
 * (checked by test/contracts/pythonContracts.spec.js).
 */
export function buildShadowEvalPayload({ query, answer, context = [], traceId = null, domain = 'general' }) {
  return {
    query: String(query || ''),
    answer: String(answer || ''),
    context: Array.isArray(context) ? context.map(String) : [],
    trace_id: traceId,
    domain,
  };
}

export class ChatApplicationService {
  constructor({
    threadRepo = null,
    messageRepo = null,
    dbService = null,
    agent = agentService,
    threadState = null,
    threadSummary = null,
  } = {}) {
    this.threadRepo = threadRepo || createThreadRepoAdapter(dbService);
    this.messageRepo = messageRepo || createMessageRepoAdapter(dbService);
    this.agentService = agent;
    this.threadState = threadState || (dbService ? new SessionFactMatrixService({ db: dbService }) : sessionFactMatrixService);
    this.threadSummary = threadSummary || (dbService ? new ThreadSummaryService({ db: dbService }) : threadSummaryService);
  }

  normalizeAttachments(message = '', attachments = []) {
    if (Array.isArray(attachments) && attachments.length > 0) {
      return attachments;
    }
    const q = String(message);
    const parsed = [];
    const filename = pastedAttachmentName(q);
    if (filename) {
      parsed.push({
        filename,
        content: q,
      });
    }
    return parsed;
  }

  async processChat({ message, attachments = [], threadId = null, sessionContext = null, requestId = null, ragMode = 'baseline' }) {
    const query = String(message || '');
    const normalizedAttachments = this.normalizeAttachments(query, attachments);

    const ensuredThread = await this.threadRepo.ensureThread(
      threadId || sessionContext?.threadId || undefined,
      query.slice(0, 80),
      sessionContext?.sessionId || null,
    );
    const existingMessages = ensuredThread?.id
      ? await Promise.resolve(this.messageRepo.getThreadMessages(ensuredThread.id, 50)).catch(swallow('application.chat.ChatApplicationService.processChat', []))
      : [];
    const [contextMatrix, threadSummary] = ensuredThread?.id
      ? await Promise.all([
        this.threadState.getThreadFactMatrix(ensuredThread.id).catch(swallow('application.chat.ChatApplicationService.threadState', {})),
        Promise.resolve().then(() => this.threadSummary.getSummary(ensuredThread.id))
          .catch(swallow('application.chat.ChatApplicationService.threadSummary', { summary: null })),
      ])
      : [{}, { summary: null }];
    // Tier 1: Non-invasive Coreference & Follow-Up Context Resolution
    const { rewrittenQuery, wasRewritten, entities: extractedEntities } = preRouterRewriter.resolveQuery(query, existingMessages);
    const queryToProcess = wasRewritten ? rewrittenQuery : query;

    // Tier 4: Episodic Memory Retrieval for past references outside active window (0 extra DB queries)
    const recalled = await episodicMemoryService.retrieveRelevantPastContext(queryToProcess, ensuredThread?.id, 2, existingMessages, ACTIVE_WINDOW_MESSAGES).catch(swallow('application.chat.ChatApplicationService.processChat', []));

    // The thread within its token budget. Each agent then takes only the part it needs
    // (services/threadContext.js).
    const historyContext = optimizeChatHistory(existingMessages, ACTIVE_WINDOW_MESSAGES, HISTORY_TOKEN_BUDGET, contextMatrix, {
      summary: threadSummary?.summary || null,
      recalled,
    });

    // A question the last answer could not finish without more input (e.g. which engineer).
    // Only the immediately previous answer counts, so a pending request lasts one turn.
    const lastMessage = existingMessages[existingMessages.length - 1];
    const pendingRequest = lastMessage?.role === 'assistant' ? lastMessage.metadata?.pendingRequest || null : null;

    // The records the last answer was about, for "which of those are overdue?".
    const recordFocus = lastMessage?.role === 'assistant' ? lastMessage.metadata?.recordFocus || null : null;

    // The last answer in full, for "audit this report". A question back to the user is not a report.
    const lastWasQuestion = lastMessage?.metadata?.needsClarification || String(lastMessage?.metadata?.summaryAgent?.reason || '').startsWith('asked_for_');
    const previousAnswer = lastMessage?.role === 'assistant' && !lastWasQuestion
      ? lastMessage.content || null
      : null;

    const result = await this.agentService.processQuery(queryToProcess, {
      threadId: ensuredThread.id,
      sessionId: sessionContext?.sessionId || null,
      userId: sessionContext?.userId || null,
      signedInUser: sessionContext?.signedInUser || null,
      ragMode,
      attachments: normalizedAttachments,
      history: historyContext,
      contextMatrix,
      entities: extractedEntities,
      pendingRequest,
      recordFocus,
      previousAnswer,
      threadAttachment: latestThreadAttachment(existingMessages),
    });

    const decision = result.meta?.decision || {};
    const routingPlan = decision.routingPlan || {};
    const routedDomains = Array.isArray(routingPlan.domains) ? routingPlan.domains : [];

    // Integrations the question needed but could not use, checked by agentService before any
    // tool ran. The chat UI shows a Connect card for each and re-asks once a connection succeeds.
    const authRequired = Array.isArray(decision.authRequired) ? decision.authRequired : [];

    const sources = Array.isArray(result.sources)
      ? result.sources.map((doc) => ({
          content: doc.pageContent,
          metadata: doc.metadata,
        }))
      : [];

    const savedAttachments = attachmentsToSave(normalizedAttachments, query);
    const userMessageInput = {
      threadId: ensuredThread.id,
      role: 'user',
      content: query,
      strategy: decision.selectedPath || null,
      executorPath: decision.selectedPath || null,
      traceId: result.meta?.traceId || null,
      metadata: savedAttachments.length > 0 ? { ...decision, attachments: savedAttachments } : decision,
    };
    const assistantMessageInput = (userMessageId) => ({
      threadId: ensuredThread.id,
      role: 'assistant',
      content: result.answer,
      strategy: decision.selectedPath || null,
      executorPath: decision.selectedPath || null,
      traceId: result.meta?.traceId || null,
      citations: sources,
      metadata: {
        ...decision,
        userMessageId,
        sourceCount: sources.length,
      },
    });
    let userMessageRecord;
    let assistantMessageRecord;
    if (typeof this.messageRepo.saveMessagePair === 'function') {
      // One transaction: a thread never shows a question without its answer.
      const pair = await this.messageRepo.saveMessagePair(userMessageInput, assistantMessageInput);
      userMessageRecord = pair.user;
      assistantMessageRecord = pair.assistant;
    } else {
      userMessageRecord = await this.messageRepo.saveMessage(userMessageInput);
      assistantMessageRecord = await this.messageRepo.saveMessage(assistantMessageInput(userMessageRecord.id));
    }

    // Update thread title from default 'New Chat' to concise query-derived title
    const shortTitle = generateShortChatTitle(query, routedDomains);
    if (ensuredThread?.id && (!ensuredThread.title || ensuredThread.title === 'New Chat' || ensuredThread.title === 'Chat')) {
      if (typeof this.threadRepo?.updateThreadTitle === 'function') {
        await Promise.resolve(this.threadRepo.updateThreadTitle(ensuredThread.id, shortTitle)).catch(swallow('application.chat.ChatApplicationService.processChat'));
      }
    }

    // Trigger Non-Blocking Online Continuous Shadow Evaluation Worker (5% Traffic Sampling)
    this.triggerShadowEvaluation({
      query,
      answer: result.answer,
      context: sources.map((s) => s.content || s.pageContent || (typeof s === 'string' ? s : '')).filter(Boolean),
      traceId: result.meta?.traceId || null,
      domain: routedDomains[0] || 'general',
    });

    // After the answer: record this turn in the thread state, and fold turns that left the
    // history window into the rolling summary. Neither can fail the request; failures are logged.
    if (ensuredThread?.id && result?.answer) {
      const threadIdForMemory = ensuredThread.id;
      background('chat.threadState', () => this.threadState.mergeThreadState(
        threadIdForMemory,
        this.threadState.buildStateDelta({ query: queryToProcess, decision }),
      ));
      // Saved records carry only their id, so pair each id with the role and content just saved.
      const savedMessages = [
        ...existingMessages,
        { id: userMessageRecord?.id, role: 'user', content: query },
        { id: assistantMessageRecord?.id, role: 'assistant', content: result.answer },
      ];
      background('chat.threadSummary', () => this.threadSummary.updateRollingSummary(threadIdForMemory, savedMessages));
    }

    return {
      messageId: assistantMessageRecord.id,
      threadId: ensuredThread.id,
      threadTitle: shortTitle,
      sessionId: sessionContext?.sessionId || null,
      answer: result.answer,
      sources,
      traceId: result.meta?.traceId || null,
      feedbackToken: assistantMessageRecord.id,
      meta: {
        ...(result.meta || {}),
        ...(authRequired.length > 0 ? { authRequired } : {}),
      },
      requestId,
    };
  }

  triggerShadowEvaluation({ query, answer, context = [], traceId = null, domain = 'general' }) {
    // Non-blocking: runs after the response is sent and never fails the request,
    // but failures are logged so a broken contract or a down service is visible.
    setImmediate(async () => {
      const pythonHost = process.env.PYTHON_AI_SERVICE_URL || 'http://localhost:8000';
      try {
        const res = await fetch(`${pythonHost}/api/v1/eval/shadow-evaluate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildShadowEvalPayload({ query, answer, context, traceId, domain })),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          warn({ module: 'chat', action: 'shadowEval', status: res.status, traceId }, 'Shadow evaluation request rejected');
        }
      } catch (err) {
        warn({ module: 'chat', action: 'shadowEval', err: err?.message, traceId }, 'Shadow evaluation request failed');
      }
    });
  }

}

const chatApplicationService = new ChatApplicationService();
export default chatApplicationService;

function createThreadRepoAdapter(dbService) {
  if (!dbService) {
    return threadRepository;
  }

  return {
    ensureThread: (...args) => dbService.ensureThread(...args),
    updateThreadTitle: (...args) => (typeof dbService.updateThreadTitle === 'function' ? dbService.updateThreadTitle(...args) : null),
  };
}

function createMessageRepoAdapter(dbService) {
  if (!dbService) {
    return messageRepository;
  }

  return {
    saveMessage: (...args) => dbService.saveMessage(...args),
    ...(typeof dbService.saveMessagePair === 'function' ? { saveMessagePair: (...args) => dbService.saveMessagePair(...args) } : {}),
    getThreadMessages: (...args) => (typeof dbService.getThreadMessages === 'function' ? dbService.getThreadMessages(...args) : []),
  };
}

/**
 * Strips trailing JSON metadata, notice callouts, and debug provenance from assistant text.
 */
export function sanitizeMessagePayload(content) {
  if (typeof content !== 'string') return '';
  return content
    .replace(/\s*\{[\s\r\n]*"(?:selectedPath|intent_type|domains|routingPlan|mcpReady)"[\s\S]*\}\s*$/g, '')
    .replace(/\s*\{[\s\r\n]*"(?:meta|reasons|successGates|policy)"[\s\S]*\}\s*$/g, '')
    .replace(/^>\s*(?:✅|⚠️|💡|ℹ️|\[!NOTE\]|\[!TIP\]|\[!IMPORTANT\])\s*\*\*Notice\*\*:[^\n]*\n?/gmi, '')
    .trim();
}

/**
 * Robustly collapses all <details> accordions regardless of internal HTML formatting variations.
 */
export function collapseDetailsAccordions(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/<details>[\s\S]*?<summary>([\s\S]*?)<\/summary>[\s\S]*?<\/details>/gi, (_match, summaryContent) => {
    const cleanTitle = summaryContent.replace(/<[^>]+>/g, '').replace(/[*_`#]/g, '').trim();
    return `[Collapsed Section: ${cleanTitle || 'Details'}]`;
  });
}

/**
 * Converts bulky markdown tables into concise key-value lines.
 */
export function condenseMarkdownTables(text) {
  if (typeof text !== 'string') return '';
  const tableRegex = /(\|[^\n]+\|\n\|[\s:|-]+\|\n(?:\|[^\n]+\|\n?)+)/g;
  return text.replace(tableRegex, (fullTable) => {
    const lines = fullTable.trim().split('\n').filter(Boolean);
    if (lines.length < 3) return fullTable;
    
    const headers = lines[0].split('|').map(s => s.trim()).filter(Boolean);
    const dataRows = lines.slice(2);
    
    const extractedPairs = [];
    for (const row of dataRows) {
      const cols = row.split('|').map(s => s.replace(/[*_`]/g, '').trim()).filter(Boolean);
      if (cols.length >= 2) {
        extractedPairs.push(`${cols[0]}: ${cols[1]}`);
      }
    }
    
    if (extractedPairs.length > 0) {
      return `[Table Summary: ${extractedPairs.slice(0, 6).join(' | ')}]`;
    }
    return `[Table: ${headers.join(', ')} (${dataRows.length} rows)]`;
  });
}

/**
 * Condenses an assistant response according to its recency distance from active turn.
 */
export function condenseAssistantContent(content, recencyIndex, totalMessages) {
  const sanitized = sanitizeMessagePayload(content);
  // Immediate previous turn: keep high-resolution, but collapse accordions
  if (recencyIndex >= totalMessages - 2) {
    return collapseDetailsAccordions(sanitized);
  }

  // Older assistant messages in active window: collapse accordions and condense tables
  let condensed = collapseDetailsAccordions(sanitized);
  condensed = condenseMarkdownTables(condensed);

  // If still long (>300 chars), extract executive bottom line or first 280 chars
  if (condensed.length > 300) {
    const bottomLineMatch = condensed.match(/(?:Executive (?:Summary|Bottom Line)|Bottom Line|Key Insights)[^\n]*\n+([^\n]+)/i);
    if (bottomLineMatch && bottomLineMatch[1]) {
      condensed = `[Summary: ${bottomLineMatch[1].replace(/[*_`>]/g, '').trim().slice(0, 200)}]`;
    } else {
      condensed = condensed.slice(0, 280).trim() + '... [Condensed]';
    }
  }

  return condensed;
}

function historyTokens(messages) {
  return messages.reduce((sum, msg) => sum + estimateTokens(typeof msg.content === 'string' ? msg.content : ''), 0);
}

/**
 * Sliding window + state anchoring for chat history, within a token budget.
 *
 * Keeps the latest `maxActiveTurns` messages (older assistant answers condensed). Earlier turns are
 * represented by one system message: the thread state, and the rolling summary when one exists
 * (else the recent earlier questions). Over budget, older assistant answers are shortened first,
 * then the oldest messages of the window are dropped. The last two messages are always kept, the
 * last answer shortened when it alone is over the budget.
 * @param {Array} messages thread messages, oldest first
 * @param {number} maxActiveTurns messages kept verbatim
 * @param {number} maxBudgetTokens token budget for everything returned
 * @param {Object} contextMatrix thread state (services/sessionFactMatrix.js)
 * @param {{ summary?: string|null, recalled?: Array<{role: string, content: string}> }} memory rolling
 *   summary of earlier turns, and older messages the question refers back to
 */
export function optimizeChatHistory(messages = [], maxActiveTurns = 8, maxBudgetTokens = 625, contextMatrix = {}, memory = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  // Step 1: Pre-process and progressively condense assistant & user messages
  const processedMessages = messages.map((m, idx) => {
    if (m.role === 'assistant' && typeof m.content === 'string') {
      const condensed = condenseAssistantContent(m.content, idx, messages.length);
      return { ...m, content: condensed };
    }
    if (m.role === 'user' && typeof m.content === 'string') {
      const sanitized = withoutPastedDocument(sanitizeMessagePayload(m.content));
      return { ...m, content: sanitized };
    }
    return m;
  });

  const matrixPrompt = sessionFactMatrixService.formatMatrixAsSystemPrompt(contextMatrix);
  const summary = typeof memory?.summary === 'string' ? memory.summary.trim() : '';

  // Step 2: Split into archived older messages and active window
  const activeMessages = processedMessages.slice(-maxActiveTurns);
  const olderMessages = processedMessages.slice(0, -maxActiveTurns);

  // Step 3: One system anchor for everything before the window
  const anchorSections = [];
  if (matrixPrompt) {
    anchorSections.push(matrixPrompt);
  }
  if (summary) {
    anchorSections.push(`[System Memory: Conversation Summary Anchor]\nSummary of earlier turns: ${summary}`);
  } else if (olderMessages.length > 0) {
    const keyTopics = olderMessages
      .filter((m) => m.role === 'user')
      .map((m) => String(m.content || '').replace(/\[Attachment:[^\]]+\]/gi, '').slice(0, 45).trim())
      .filter(Boolean)
      .slice(-4);
    anchorSections.push(`[System Memory: Conversation Summary Anchor]\nPrior topics discussed in this session: ${keyTopics.join(' | ')}. (${olderMessages.length} earlier turns archived)`);
  }

  const recalled = (Array.isArray(memory?.recalled) ? memory.recalled : [])
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${collapseDetailsAccordions(sanitizeMessagePayload(m.content)).replace(/\s+/g, ' ')}`);
  if (recalled.length > 0) {
    anchorSections.push(`[System Memory: Earlier In This Thread] (figures may be out of date)\n${recalled.join('\n')}`);
  }

  const result = anchorSections.length > 0
    ? [{ role: 'system', content: anchorSections.join('\n\n') }, ...activeMessages]
    : [...activeMessages];
  const firstMessage = anchorSections.length > 0 ? 1 : 0;

  // Step 4: Token budget. First shorten older assistant answers, then drop the oldest messages.
  for (let i = firstMessage; i < result.length - 2 && historyTokens(result) > maxBudgetTokens; i++) {
    if (result[i].role === 'assistant' && result[i].content.length > 150) {
      result[i] = { ...result[i], content: result[i].content.slice(0, 140).trim() + '... [Condensed]' };
    }
  }
  while (historyTokens(result) > maxBudgetTokens && result.length - firstMessage > 2) {
    result.splice(firstMessage, 1);
  }
  const last = result[result.length - 1];
  const over = historyTokens(result) - maxBudgetTokens;
  if (over > 0 && last?.role === 'assistant') {
    const keep = Math.max(280, (estimateTokens(last.content) - over) * 4 - 20);
    if (keep < last.content.length) result[result.length - 1] = { ...last, content: `${last.content.slice(0, keep).trim()}... [Condensed]` };
  }

  return result;
}

/**
 * Derives a clean, concise short chat header (<=40 chars) from the user query or domain intent.
 */
export function generateShortChatTitle(query, domains = []) {
  if (!query || typeof query !== 'string') return 'New Chat';

  // Strip file executive summaries, attachments, or system markdown
  let clean = query
    .replace(/\[Attachment:\s*[^\]]+\]/gi, '')
    .replace(/# Document Executive Context:[^\n]+/gi, '')
    .replace(/^#+\s+/gm, '')
    .replace(/[*_`~>]/g, '')
    .trim();

  // Strip conversational filler prefixes
  clean = clean
    .replace(/^(can\s+you\s+(please\s+)?(tell\s+me\s+about|provide|give|generate|show|analyze|summarize|evaluate|draft|create|help\s+me\s+with)\s+)/i, '')
    .replace(/^(please\s+(provide|give|generate|show|analyze|summarize|evaluate|draft|create|help\s+me\s+with)\s+)/i, '')
    .replace(/^(what\s+is\s+the|what\s+are\s+the|how\s+to|how\s+do\s+I|tell\s+me\s+about|give\s+me\s+(the\s+)?|i\s+need\s+(to\s+)?|i\s+want\s+(to\s+)?)\s+/i, '')
    .trim();

  // If empty after stripping filler, fallback to domains or initial slice
  if (!clean) {
    if (Array.isArray(domains) && domains.length > 0) {
      const d = domains[0];
      const domainLabels = {
        dora: 'DORA Metrics Audit',
        delivery: 'Delivery Bottlenecks',
        sbi: 'SBI Feedback Generator',
        people: 'Personnel Growth & 1-on-1s',
        sprint: 'Sprint Capacity Planning',
        retro: 'Sprint Retrospective',
        roadmap: 'Roadmap Alignment',
        okr: 'OKR Progress Review',
        sop: 'SOP Compliance & On-Call',
        critic: 'Executive Report Audit',
      };
      if (domainLabels[d]) return domainLabels[d];
    }
    return query.slice(0, 36).trim() || 'New Chat';
  }

  // Capitalize the first letter
  clean = clean.charAt(0).toUpperCase() + clean.slice(1);

  // Truncate cleanly at word boundary up to 40 chars
  if (clean.length > 40) {
    const cut = clean.slice(0, 38);
    const lastSpace = cut.lastIndexOf(' ');
    clean = (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim() + '…';
  }

  return clean;
}

