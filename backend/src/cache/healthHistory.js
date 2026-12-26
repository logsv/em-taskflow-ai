/**
 * Backend health checks of the last 30 days, kept in Redis under one key. The one-minute
 * `health-check-schedule` is the only writer. Time without checks (the checker was off) is not
 * counted as up or down.
 */
import { getClient } from './toolResultCache.js';
import { recordHandledError } from '../core/safe.js';

export const HEALTH_HISTORY_KEY = 'health:history';
export const HEALTH_DAYS = 30;
const DAY_MS = 86400000;
const TTL_SECONDS = (HEALTH_DAYS + 1) * 24 * 60 * 60;
// Checks run every minute; a longer silence means that the checker itself was off.
const MAX_GAP_MS = 5 * 60 * 1000;
const EMPTY = { days: {}, outages: [], lastAt: null };

/** The history with one more check. Pure. */
export function addCheck(history, up, now = Date.now()) {
  const oldest = now - HEALTH_DAYS * DAY_MS;
  const at = new Date(now).toISOString();
  const day = at.slice(0, 10);
  const days = Object.fromEntries(Object.entries(history.days).filter(([d]) => d >= new Date(oldest).toISOString().slice(0, 10)));
  const count = days[day] || { up: 0, down: 0 };
  days[day] = up ? { ...count, up: count.up + 1 } : { ...count, down: count.down + 1 };

  const lastAt = history.lastAt ? new Date(history.lastAt).getTime() : null;
  const checkerWasOff = lastAt !== null && now - lastAt > MAX_GAP_MS;
  const outages = history.outages
    .filter((o) => !o.end || new Date(o.end).getTime() >= oldest)
    // When the outage ended is unknown if nobody was checking, so it gives no recovery time.
    .filter((o) => o.end || !checkerWasOff)
    .map((o) => (o.end || !up ? o : { ...o, end: at }));
  if (!up && !outages.some((o) => !o.end)) outages.push({ start: at, end: null });
  return { days, outages, lastAt: at };
}

/** Availability from the checks, or null values when there are none. Pure. */
export function summariseHealth({ days, outages }) {
  const counts = Object.values(days);
  const up = counts.reduce((sum, d) => sum + d.up, 0);
  const checks = up + counts.reduce((sum, d) => sum + d.down, 0);
  return { checks, availabilityPct: checks ? Number(((up / checks) * 100).toFixed(2)) : null, outages };
}

/** @returns {Promise<object|null>} null when Redis cannot be read */
export async function readHealthHistory() {
  try {
    const redis = await getClient();
    if (!redis) return null;
    const raw = await redis.get(HEALTH_HISTORY_KEY);
    return raw ? JSON.parse(raw) : EMPTY;
  } catch (err) {
    recordHandledError('cache.healthHistory.read', err);
    return null;
  }
}

/** Save one check. Resolves even on failure (logged). */
export async function recordHealthCheck(up) {
  const history = await readHealthHistory();
  if (!history) return false;
  try {
    const redis = await getClient();
    await redis.set(HEALTH_HISTORY_KEY, JSON.stringify(addCheck(history, up)), 'EX', TTL_SECONDS);
    return true;
  } catch (err) {
    recordHandledError('cache.healthHistory.save', err);
    return false;
  }
}
