/**
 * Redis copy of the latest audit's figures (ADR-010). Every audit overwrites it, and readers always
 * show the audit time with it. em_audit_runs holds the same run, so a miss reads that instead.
 */
import databaseService from '../db/postgres.js';
import { getClient } from './toolResultCache.js';
import { recordHandledError } from '../core/safe.js';

export const AUDIT_METRICS_KEY = 'audit:metrics:latest';
// Audits run every 4 hours. The limit only matters when a later audit could not write its copy.
export const AUDIT_METRICS_TTL_SECONDS = 24 * 60 * 60;

/** Save a finished audit run. Resolves even on failure (logged). */
export async function saveAuditMetrics({ summaryMarkdown: _text, slackStatus: _slack, ...figures }) {
  try {
    const redis = await getClient();
    if (!redis) return false;
    await redis.set(AUDIT_METRICS_KEY, JSON.stringify(figures), 'EX', AUDIT_METRICS_TTL_SECONDS);
    return true;
  } catch (err) {
    recordHandledError('cache.auditMetricsCache.save', err);
    return false;
  }
}

/** The latest audit's figures, or null when no audit has run. */
export async function readAuditMetrics() {
  try {
    const redis = await getClient();
    const raw = redis ? await redis.get(AUDIT_METRICS_KEY) : null;
    if (raw) return JSON.parse(raw);
  } catch (err) {
    recordHandledError('cache.auditMetricsCache.read', err);
  }
  return databaseService.getLatestAuditRun();
}
