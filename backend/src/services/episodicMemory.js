import databaseService from '../db/postgres.js';
import { info, warn } from '../utils/logger.js';
import { swallow, recordHandledError } from '../core/safe.js';

/**
 * Tier 4: Episodic Semantic Memory Retrieval
 * Searches past thread messages in PostgreSQL for long-running conversations
 * when a user refers to past discussions outside the active sliding window.
 */
export class EpisodicMemoryService {
  constructor({ db = databaseService } = {}) {
    this.db = db;
  }

  /**
   * Retrieves relevant historical message snippets if query references past conversation.
   * Prioritizes already loaded in-memory existingMessages to prevent duplicate database queries.
   * @param {string} query
   * @param {string} threadId
   * @param {number} limit
   * @param {Array<Object>|null} existingMessages
   * @param {number} activeWindow latest messages the prompt already has; only older ones are searched
   * @returns {Promise<Array<{ role: string, content: string, createdAt: string }>>}
   */
  async retrieveRelevantPastContext(query = '', threadId = null, limit = 2, existingMessages = null, activeWindow = 6) {
    if (!query || query.trim().length < 5) {
      return [];
    }

    const q = String(query).toLowerCase();
    const isPastReference =
      /\b(earlier|previously|before|we discussed|you mentioned|as said|in the beginning|last time|what was|what did we decide)\b/i.test(q);

    if (!isPastReference) {
      return [];
    }

    try {
      // Prioritize in-memory existingMessages to avoid redundant database roundtrips
      let allMessages = Array.isArray(existingMessages) && existingMessages.length > 0
        ? existingMessages
        : null;

      if (!allMessages && threadId) {
        allMessages = await this.db.getThreadMessages(threadId, 50).catch(swallow('services.episodicMemory.retrieveRelevantPastContext', []));
      }

      if (!Array.isArray(allMessages) || allMessages.length <= activeWindow) {
        return [];
      }

      const olderMessages = allMessages.slice(0, -activeWindow);
      const queryTerms = q
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 3 && !['what', 'when', 'where', 'which', 'about', 'earlier', 'discussed', 'mentioned'].includes(t));

      if (queryTerms.length === 0) {
        return [];
      }

      // Rank older messages by term match density
      const scored = olderMessages.map((msg) => {
        const text = String(msg.content || '').toLowerCase();
        let matches = 0;
        for (const term of queryTerms) {
          if (text.includes(term)) matches += 1;
        }
        return { msg, score: matches };
      });

      const relevant = scored
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((item) => ({
          role: item.msg.role,
          content: String(item.msg.content || '').slice(0, 300),
          createdAt: item.msg.created_at,
        }));

      if (relevant.length > 0) {
        info('Episodic memory retrieved relevant past context', {
          threadId,
          count: relevant.length,
        });
      }

      return relevant;
    } catch (err) {
      warn('Episodic memory retrieval failed gracefully', { err: err.message });
      return [];
    }
  }
}

const episodicMemoryService = new EpisodicMemoryService();
export default episodicMemoryService;
