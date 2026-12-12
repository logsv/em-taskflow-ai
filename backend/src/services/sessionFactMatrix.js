import { z } from 'zod/v4';
import databaseService from '../db/postgres.js';
import { info, warn } from '../utils/logger.js';
import { connectRedis } from '../cache/redisConnect.js';
import { swallow, recordHandledError } from '../core/safe.js';

/**
 * Per-thread state ("fact matrix"), stored in chat_threads.context_matrix.
 *
 * It is built from what the turn already decided in structured form (routing plan, capabilities,
 * the engineer the roster resolved), never parsed from answer text. It holds references, not live
 * figures: metrics such as DORA or sprint capacity are fetched live each turn (ADR-010).
 */
export const THREAD_STATE_VERSION = 2;

const MAX_LIST = 4;

export const ThreadStateSchema = z.object({
  version: z.literal(THREAD_STATE_VERSION),
  domains: z.array(z.string()).max(MAX_LIST),
  capabilities: z.array(z.string()).max(MAX_LIST),
  engineer: z.object({ id: z.string(), name: z.string().nullable() }).optional(),
  lastQuestion: z.string().max(160),
  updatedAt: z.string(),
});

let redisClient = null;
let isRedisAvailable = false;
const REDIS_KEY_PREFIX = 'thread:state:v2:';
const TTL_SECONDS = 86400; // 24 hours

export async function initFactMatrixRedis() {
  try {
    const client = await connectRedis({
      onAvailability: (ok) => { isRedisAvailable = ok; },
      onError: (err) => warn(`Redis thread-state error: ${err?.message}`),
    });
    if (client) {
      redisClient = client;
      isRedisAvailable = true;
      info('Connected to Redis for the thread-state cache');
    }
  } catch (_e) {
    recordHandledError('services.sessionFactMatrix.initFactMatrixRedis', _e);
    isRedisAvailable = false;
  }
}

function isCurrentState(value) {
  return !!value && typeof value === 'object' && value.version === THREAD_STATE_VERSION;
}

export class SessionFactMatrixService {
  constructor({ db = databaseService } = {}) {
    this.db = db;
  }

  /**
   * The thread's state: Redis first, then Postgres. A state written by an older version (v1 kept
   * metrics parsed from answers) counts as no state. No per-process copy is kept, so every API
   * instance sees the latest saved state.
   * @param {string} threadId
   * @returns {Promise<Object>}
   */
  async getThreadFactMatrix(threadId) {
    if (!threadId) return {};

    if (isRedisAvailable && redisClient) {
      try {
        const cached = await redisClient.get(`${REDIS_KEY_PREFIX}${threadId}`);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (isCurrentState(parsed)) return parsed;
        }
      } catch (_err) { recordHandledError('services.sessionFactMatrix.getThreadFactMatrix', _err); }
    }

    try {
      const dbState = await this.db.getThreadContextMatrix(threadId);
      if (isCurrentState(dbState)) {
        if (isRedisAvailable && redisClient) {
          redisClient.setex(`${REDIS_KEY_PREFIX}${threadId}`, TTL_SECONDS, JSON.stringify(dbState)).catch(swallow('services.sessionFactMatrix.getThreadFactMatrix'));
        }
        return dbState;
      }
    } catch (_err) { recordHandledError('services.sessionFactMatrix.getThreadFactMatrix', _err); }

    return {};
  }

  /**
   * The state change for one finished turn, from the agent's decision. `engineer` is included
   * only when the roster resolved one, so a later turn about something else keeps it.
   * @param {{ query: string, decision: Object }} turn
   * @returns {Object} a valid ThreadStateSchema object
   */
  buildStateDelta({ query = '', decision = {} } = {}) {
    const domains = Array.isArray(decision?.routingPlan?.domains) ? decision.routingPlan.domains.map(String) : [];
    const capabilities = Array.isArray(decision?.capabilities) ? decision.capabilities.map(String) : [];
    const engineerId = decision?.focusEngineer?.id ? String(decision.focusEngineer.id) : null;
    return ThreadStateSchema.parse({
      version: THREAD_STATE_VERSION,
      domains: domains.slice(0, MAX_LIST),
      capabilities: capabilities.slice(0, MAX_LIST),
      ...(engineerId ? { engineer: { id: engineerId, name: decision.focusEngineer.name ? String(decision.focusEngineer.name) : null } } : {}),
      lastQuestion: String(query || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Merge a turn's delta into the stored state in one database statement (concurrent turns both
   * land), then drop the Redis copy so the next read sees the merged row.
   * @returns {Promise<Object|null>} the merged state, or null when the thread does not exist
   */
  async mergeThreadState(threadId, delta) {
    if (!threadId) return null;
    const valid = ThreadStateSchema.parse(delta);
    const merged = await this.db.mergeThreadContextMatrix(threadId, valid);
    if (isRedisAvailable && redisClient) {
      redisClient.del(`${REDIS_KEY_PREFIX}${threadId}`).catch(swallow('services.sessionFactMatrix.mergeThreadState'));
    }
    return merged;
  }

  /**
   * The state as a short system-prompt block, or '' when there is none.
   * @param {Object} state
   * @returns {string}
   */
  formatMatrixAsSystemPrompt(state = {}) {
    if (!isCurrentState(state)) return '';
    const lines = ['[System Memory: Thread State]'];
    if (state.engineer?.id) {
      lines.push(`Engineer in focus: ${state.engineer.name ? `${state.engineer.name} (${state.engineer.id})` : state.engineer.id}`);
    }
    if (Array.isArray(state.domains) && state.domains.length > 0) {
      lines.push(`Last topic: ${state.domains.join(', ')}`);
    }
    if (state.lastQuestion) {
      lines.push(`Last question: ${state.lastQuestion}`);
    }
    return lines.length > 1 ? lines.join('\n') : '';
  }
}

const sessionFactMatrixService = new SessionFactMatrixService();
export default sessionFactMatrixService;
