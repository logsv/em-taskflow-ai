/**
 * Short-lived Redis copy of live tool results (Jira, Notion, GitHub, Google Calendar, Slack).
 *
 * The tool harness saves every usable live result here for 5 minutes and reads it back only when the
 * live call fails. The record store (recordStore.js, ADR-016) reads its copy first. It replaces the PostgreSQL snapshot fallback (ADR-010): nothing
 * here is written to a database, and an expired or missing entry means "no data", never an older copy.
 *
 * Cache failures never break a request: they are logged and treated as a miss.
 * Disabled under NODE_ENV=test unless a client is injected, so specs never share cached results.
 */
import crypto from 'crypto';
import { connectRedis } from './redisConnect.js';
import { recordHandledError } from '../core/safe.js';
import { info, warn } from '../utils/logger.js';

export const TOOL_RESULT_TTL_SECONDS = 300;
const KEY_PREFIX = 'toolres:';

let client = null;
let available = false;
let connecting = null;
let injected = false;

/** JSON with sorted object keys, so the same arguments in another order hit the same entry. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function toolResultKey(toolName, source, args = {}) {
  const hash = crypto.createHash('sha256').update(stableStringify(args)).digest('hex').slice(0, 32);
  return `${KEY_PREFIX}${toolName}:${source}:${hash}`;
}

/** The shared Redis client, or null when Redis is not reachable. */
export async function getClient() {
  if (injected) return available ? client : null;
  if (process.env.NODE_ENV === 'test') return null;
  if (client) return available ? client : null;
  if (!connecting) {
    connecting = connectRedis({
      onAvailability: (ok) => { available = ok; },
      onError: (err) => warn({ module: 'toolResultCache', err: err.message }, 'Redis error (tool result cache)'),
    }).then((c) => {
      client = c;
      available = !!c;
      if (c) info({ module: 'toolResultCache' }, 'Connected to Redis for the tool result cache');
      else warn({ module: 'toolResultCache' }, 'Redis unreachable: live tool results are not cached, failed live calls return no data');
      return c;
    }).catch((err) => {
      recordHandledError('cache.toolResultCache.connect', err);
      return null;
    });
  }
  await connecting;
  return available ? client : null;
}

/**
 * Save a live result. Resolves even on failure (logged).
 * @returns {Promise<boolean>} whether it was stored
 */
export async function saveToolResult(toolName, source, args, data) {
  try {
    const redis = await getClient();
    if (!redis) return false;
    const entry = JSON.stringify({ cachedAt: new Date().toISOString(), data });
    await redis.set(toolResultKey(toolName, source, args), entry, 'EX', TOOL_RESULT_TTL_SECONDS);
    return true;
  } catch (err) {
    recordHandledError('cache.toolResultCache.save', err);
    return false;
  }
}

/**
 * Read a cached live result.
 * @returns {Promise<{ cachedAt: string, data: any } | null>} null on miss, expiry or Redis failure
 */
export async function readToolResult(toolName, source, args) {
  try {
    const redis = await getClient();
    if (!redis) return null;
    const raw = await redis.get(toolResultKey(toolName, source, args));
    if (!raw) return null;
    const entry = JSON.parse(raw);
    return entry && entry.cachedAt ? entry : null;
  } catch (err) {
    recordHandledError('cache.toolResultCache.read', err);
    return null;
  }
}

/**
 * Remove every kept result, so the next read is live.
 * @returns {Promise<boolean>} false when Redis could not be reached or did not finish
 */
export async function clearToolResults() {
  try {
    const redis = await getClient();
    if (!redis) return false;
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', 200);
      if (keys.length > 0) await redis.del(...keys);
      cursor = next;
    } while (cursor !== '0');
    return true;
  } catch (err) {
    recordHandledError('cache.toolResultCache.clear', err);
    return false;
  }
}

/** Test hook: use this client (an ioredis-like object), or null to disable. */
export function setToolResultCacheClientForTests(testClient) {
  injected = testClient !== undefined;
  client = testClient || null;
  available = !!testClient;
  connecting = null;
}
