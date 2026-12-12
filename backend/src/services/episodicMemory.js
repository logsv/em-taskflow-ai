import { z } from 'zod/v4';
import databaseService from '../db/postgres.js';
import pythonAIServiceClient from '../pythonAi/client.js';
import identityService from './identityService.js';
import { llmCall } from '../llm/gateway.js';
import { info } from '../utils/logger.js';
import { swallow, recordHandledError } from '../core/safe.js';

/**
 * Episodic memory (ADR-014): durable facts, decisions, commitments and preferences the owner
 * stated in earlier conversations, kept across threads in chat_memories (taskflow_backend).
 *
 * - Write (after the answer, in the background): the local model reads the user's message and the
 *   existing memories most similar to it (the same hybrid search as reads), and returns add /
 *   update / invalidate operations (Mem0-style). Rows are superseded or invalidated, never deleted.
 * - Read (before the answer): hybrid search, vector (Python /api/v1/embeddings) plus English
 *   full-text, fused by reciprocal rank, with a boost for the engineer in focus and a recency decay.
 *   Without embeddings it falls back to full-text only; the failure is recorded.
 *
 * Memories never hold figures: metrics are fetched live (ADR-010).
 */

export const MEMORY_KINDS = ['fact', 'decision', 'commitment', 'preference'];
const KINDS = MEMORY_KINDS;
const SUBJECT_TYPES = ['engineer', 'team', 'repository', 'general'];

/** Turns shorter than this are questions or follow-ups, never worth an extraction call. */
export const MIN_WORDS_TO_REMEMBER = 5;
/** Below this cosine similarity a vector hit is noise for nomic-embed-text. */
export const MIN_VECTOR_SIMILARITY = 0.6;
/**
 * A memory this close to the question is about it, so it may be shown to the user on its own
 * (the connect prompt). Measured on nomic-embed-text: questions about a memory scored 0.74-0.91,
 * unrelated questions sharing its words (same team, other topic) at most 0.66.
 */
export const STRONG_MATCH_SIMILARITY = 0.72;
const RRF_K = 60;
const FOCUS_BOOST = 1 / (RRF_K + 1);
const RECENCY_HALF_LIFE_DAYS = 90;
const QUERY_EMBED_TIMEOUT_MS = 3000;

/** A number with a metric unit is a figure: those are re-fetched live. ("every 2 weeks" is a cadence, kept.) */
const FIGURE_PATTERN = /\d+(?:\.\d+)?\s*(?:%|percent|hours?|hrs?|h\b|deploys?|points?|pts|minutes?|mins?|ms\b)/i;
/** chat_memories.embedding is vector(768) (nomic-embed-text). Other sizes are stored without a vector. */
export const MEMORY_VECTOR_DIMENSIONS = 768;

export const MemoryOpsSchema = z.object({
  operations: z.array(z.object({
    op: z.enum(['add', 'update', 'invalidate']),
    target_id: z.number().int().nullable(),
    kind: z.enum(KINDS),
    subject_type: z.enum(SUBJECT_TYPES),
    subject_name: z.string().max(80).nullable(),
    content: z.string().max(300),
  })).max(5),
});

const EXTRACTION_PROMPT = [
  "You maintain long-term memory for an engineering manager's assistant.",
  "From the USER's latest message only, extract durable facts, decisions, commitments or preferences the user stated",
  'about engineers, teams, repositories, or how they like to work. Use the assistant answer only to understand what the user refers to.',
  'Never store numbers, metrics, scores or anything only the assistant said.',
  "Compare with the existing memories: 'update' with target_id when the user corrects or changes one,",
  "'invalidate' with target_id when the user says one is no longer true, 'add' for new information (target_id null).",
  'Return no operations when there is nothing durable: questions, requests for reports or analysis, greetings.',
  'Make one operation per distinct piece of information; a message can hold several.',
  "kind: 'decision' for something decided or agreed, 'commitment' for something someone will do,",
  "'preference' for how the user likes to work (subject_type 'general'), 'fact' for anything else.",
  'Leave existing memories alone unless the user changed them.',
  'Write each memory as one short standalone sentence that names its subject,',
  "e.g. 'The platform team moves to weekly releases from January.' or 'The user prefers short 1-on-1 notes.'",
].join(' ');

function words(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean);
}

function dayOf(iso) {
  return String(iso || '').slice(0, 10);
}

/**
 * Fuse vector and keyword hits by reciprocal rank, boost the engineer in focus, decay by age.
 * @returns {Array} the top `limit` memories, best first, each with `score`, and `similarity`
 *   (cosine to the question) when vector search found it, else null
 */
export function rankMemories({ vectorHits = [], textHits = [], focusEngineerId = null, now = Date.now(), limit = 5 } = {}) {
  const byId = new Map();
  const add = (hits, similarityOf) => hits.forEach((m, rank) => {
    const entry = byId.get(m.id) || { memory: m, rrf: 0, similarity: null };
    entry.rrf += 1 / (RRF_K + rank + 1);
    entry.similarity = entry.similarity ?? similarityOf(m);
    byId.set(m.id, entry);
  });
  add(vectorHits.filter((m) => (m.score ?? 0) >= MIN_VECTOR_SIMILARITY), (m) => m.score);
  add(textHits, () => null);

  return [...byId.values()]
    .map(({ memory, rrf, similarity }) => {
      const ageDays = Math.max(0, (now - Date.parse(memory.createdAt || now)) / 86400000);
      const focus = focusEngineerId && memory.subjectType === 'engineer' && memory.subjectId === focusEngineerId ? FOCUS_BOOST : 0;
      return { ...memory, similarity, score: (rrf + focus) * (0.5 + 0.5 * 2 ** (-ageDays / RECENCY_HALF_LIFE_DAYS)) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * The memories that answer the question on their own, as a short block for the user: shown with
 * the connect prompt when the integrations a question needs are not connected. Only strong vector
 * matches (keyword overlap alone is too loose to show). '' when there are none.
 */
export function formatRememberedNotes(memories = [], { limit = 3 } = {}) {
  const strong = (Array.isArray(memories) ? memories : [])
    .filter((m) => typeof m.similarity === 'number' && m.similarity >= STRONG_MATCH_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit);
  if (strong.length === 0) return '';
  return ['**From your earlier notes** (what you told me before, not live data):', ...strong.map((m) => `- ${dayOf(m.createdAt)}: ${m.content}`)].join('\n');
}

/** Memories as a system-prompt block, or '' when there are none. */
export function formatMemoriesForPrompt(memories = []) {
  if (!Array.isArray(memories) || memories.length === 0) return '';
  const lines = memories.map((m) => {
    const subject = m.subjectType === 'general' ? '' : `, ${m.subjectType} ${m.subjectId}`;
    return `- (${dayOf(m.createdAt)}, ${m.kind}${subject}) ${m.content}`;
  });
  return ['[System Memory: Long-term]', 'What the user said in earlier conversations (dated; may be out of date, live data wins):', ...lines].join('\n');
}

export class EpisodicMemoryService {
  constructor({ db = databaseService, embedder = pythonAIServiceClient, llm = llmCall, identity = identityService } = {}) {
    this.db = db;
    this.embedder = embedder;
    this.llm = llm;
    this.identity = identity;
  }

  /**
   * Memories relevant to `query`, best first.
   * @param {{ query: string, focusEngineerId?: string|null, limit?: number }} args
   */
  async retrieve({ query = '', focusEngineerId = null, limit = 5 } = {}) {
    const q = String(query || '').trim();
    if (q.length < 3) return [];
    let vectorHits = [];
    try {
      const { model, dimensions, embeddings } = await this.embedder.embedTexts([q], { timeoutMs: QUERY_EMBED_TIMEOUT_MS });
      if (dimensions !== MEMORY_VECTOR_DIMENSIONS) throw new Error(`Embedding model ${model} has ${dimensions} dimensions; memory vectors need ${MEMORY_VECTOR_DIMENSIONS}`);
      vectorHits = await this.db.searchMemoriesByVector(embeddings[0], model, 20);
    } catch (err) {
      recordHandledError('services.episodicMemory.retrieve.vector', err);
    }
    const textHits = await this.db.searchMemoriesByText(q, 20).catch(swallow('services.episodicMemory.retrieve.text', []));
    return rankMemories({ vectorHits, textHits, focusEngineerId, limit });
  }

  /**
   * Subject id for an operation. An engineer not on the roster, and the user's own preferences,
   * become general memories.
   */
  async resolveSubject(op, focusEngineer) {
    const name = (op.subject_name || '').trim();
    if (op.kind === 'preference' && /^the user\b/i.test(String(op.content || '').trim())) {
      return { subjectType: 'general', subjectId: null };
    }
    if (op.subject_type === 'engineer') {
      const member = name ? await this.identity.resolveMember(name).catch(swallow('services.episodicMemory.resolveSubject', null)) : null;
      if (member?.id) return { subjectType: 'engineer', subjectId: String(member.id) };
      const focusMatches = focusEngineer?.id && (!name || String(focusEngineer.name || '').toLowerCase().includes(name.toLowerCase()));
      if (focusMatches) return { subjectType: 'engineer', subjectId: String(focusEngineer.id) };
      return { subjectType: 'general', subjectId: null };
    }
    if (op.subject_type === 'team' || op.subject_type === 'repository') {
      // "Platform team" and "platform" are the same subject; so are "the api repo" and "api".
      const id = name.toLowerCase().replace(/^the\s+/, '').replace(/\s+(team|squad|repo|repository)$/, '').trim();
      return id ? { subjectType: op.subject_type, subjectId: id } : { subjectType: 'general', subjectId: null };
    }
    return { subjectType: 'general', subjectId: null };
  }

  /**
   * Extract and apply memory operations for one finished turn. Throws on model or database
   * failure; the chat path runs it with `background()`, which logs it.
   * @returns {Promise<{added: number, updated: number, invalidated: number, rejected: number}|null>}
   */
  async rememberTurn({ threadId = null, userMessageId = null, query = '', answer = '', focusEngineer = null } = {}) {
    if (words(query).length < MIN_WORDS_TO_REMEMBER) return null;

    // Only memories similar to this message are offered for update: showing every memory about
    // the engineer in focus made the model fold unrelated facts into them.
    const existing = await this.retrieve({ query, focusEngineerId: focusEngineer?.id || null, limit: 8 });
    const existingText = existing.length > 0
      ? existing.map((m) => `[id ${m.id}] (${m.subjectType}${m.subjectId ? ` ${m.subjectId}` : ''}) ${m.content}`).join('\n')
      : "(none: use only 'add')";
    const focusText = focusEngineer?.id
      ? `Engineer in focus (only for "he", "she", "they" that refer to them): ${focusEngineer.name || focusEngineer.id} (${focusEngineer.id})\n`
      : '';

    const { value } = await this.llm({
      task: 'summarize',
      schema: MemoryOpsSchema,
      messages: [
        { role: 'system', content: EXTRACTION_PROMPT },
        { role: 'user', content: `${focusText}Existing memories:\n${existingText}\n\nUser message:\n${String(query).slice(0, 1500)}\n\nAssistant answer (context only):\n${String(answer || '').slice(0, 800)}` },
      ],
    });

    const existingById = new Map(existing.map((m) => [m.id, m]));
    const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
    const result = { added: 0, updated: 0, invalidated: 0, rejected: 0 };
    const writes = [];
    for (const proposed of value?.operations || []) {
      // The model sometimes "updates" an id it was never shown (seen when the assistant answer
      // restates the fact). The user still stated something new, so that is an add.
      const op = proposed.op === 'update' && !existingById.has(proposed.target_id)
        ? { ...proposed, op: 'add', target_id: null }
        : proposed;
      const content = String(op.content || '').trim();
      const needsTarget = op.op !== 'add';
      const target = needsTarget ? existingById.get(op.target_id) : null;
      const unchanged = op.op === 'update' && target && sameText(target.content, content);
      if ((needsTarget && !target) || unchanged || (op.op !== 'invalidate' && (!content || FIGURE_PATTERN.test(content)))) {
        result.rejected += 1;
        continue;
      }
      if (op.op === 'invalidate') {
        if (await this.db.invalidateMemory(op.target_id)) result.invalidated += 1;
        continue;
      }
      writes.push({ op, content, ...(await this.resolveSubject(op, focusEngineer)) });
    }
    if (writes.length === 0) {
      if (result.rejected + result.invalidated > 0) info('Episodic memory updated', { threadId, ...result });
      return result;
    }

    let embedded = null;
    try {
      embedded = await this.embedder.embedTexts(writes.map((w) => w.content));
      if (embedded.dimensions !== MEMORY_VECTOR_DIMENSIONS) {
        throw new Error(`Embedding model ${embedded.model} has ${embedded.dimensions} dimensions; memory vectors need ${MEMORY_VECTOR_DIMENSIONS}`);
      }
    } catch (err) {
      embedded = null;
      recordHandledError('services.episodicMemory.rememberTurn.embed', err); // stored without vectors; still found by keywords
    }
    for (const [i, w] of writes.entries()) {
      const memory = {
        kind: w.op.kind,
        subjectType: w.subjectType,
        subjectId: w.subjectId,
        content: w.content,
        embedding: embedded?.embeddings?.[i] || null,
        embeddingModel: embedded?.model || null,
        sourceThreadId: threadId,
        sourceMessageId: userMessageId,
      };
      if (w.op.op === 'update') {
        await this.db.supersedeMemory(w.op.target_id, memory);
        result.updated += 1;
      } else {
        await this.db.insertMemory(memory);
        result.added += 1;
      }
    }
    info('Episodic memory updated', { threadId, ...result });
    return result;
  }
}

const episodicMemoryService = new EpisodicMemoryService();
export default episodicMemoryService;
