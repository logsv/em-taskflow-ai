import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import config, { getAgentConfig, getMcpConfig } from '../config.js';
import { info, warn, error } from '../utils/logger.js';
import { createSpan } from '../utils/tracer.js';
import { provenanceFor, outcomeFrom, REDIS_CACHE_TIER } from '../core/types.js';
import { incCounter } from '../core/metrics.js';
import { saveToolResult, readToolResult } from '../cache/toolResultCache.js';
import { background } from '../core/safe.js';

export const commonHarnessSchema = z.object({
  sources: z.array(z.string()).default(['default']),
  mode: z.enum(['ANALYZE', 'LIST_RAW', 'DRILL_DOWN', 'CONCEPTUAL_ONLY']).default('ANALYZE'),
  filter: z.enum(['ALL', 'MISSED_DEADLINE', 'WIP_VIOLATION', 'HIGH_PRIORITY']).default('ALL'),
  time_window: z.enum(['7d', '30d', '90d']).default('30d'),
  fetch_fresh_data: z.boolean().default(true),
});

/**
 * ISO string for a stored row timestamp (Date, string or number), or null when it is missing or invalid.
 * Snapshot fallbacks use this for `synced_at` so answers show when the snapshot was taken, never "now".
 * @param {unknown} value
 * @returns {string|null}
 */
export function toSnapshotIso(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Newest timestamp among rows, taking the first field each row has (e.g. ['created_at', 'updated_at']).
 * @param {Array<Record<string, unknown>>} rows
 * @param {string[]} fields
 * @returns {string|null}
 */
export function newestSnapshotTime(rows = [], fields = ['created_at']) {
  const times = (Array.isArray(rows) ? rows : [])
    .map((r) => toSnapshotIso(fields.map((f) => r?.[f]).find((v) => v !== null && v !== undefined && v !== '')))
    .filter(Boolean)
    .sort();
  return times.pop() || null;
}

/**
 * "2026-11-28 14:02 UTC" for a timestamp, or null when it is unknown.
 * @param {unknown} value
 * @returns {string|null}
 */
export function formatSnapshotTime(value) {
  const iso = toSnapshotIso(value);
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : null;
}

/**
 * Reader-facing label for a PostgreSQL snapshot: "From the snapshot of 2026-11-28 14:02 UTC",
 * or "From a stored snapshot (snapshot time unknown)" when the row has no timestamp.
 * @param {unknown} value
 * @returns {string}
 */
export function snapshotLabel(value) {
  const when = formatSnapshotTime(value);
  return when ? `From the snapshot of ${when}` : 'From a stored snapshot (snapshot time unknown)';
}

/**
 * Reader-facing label for a cached live result: "From the cached live result of 2026-11-28 14:02 UTC".
 * @param {unknown} value
 * @returns {string}
 */
export function cachedResultLabel(value) {
  const when = formatSnapshotTime(value);
  return when ? `From the cached live result of ${when}` : 'From a cached live result (time unknown)';
}

const SNAPSHOT_LABEL_RE = /From the snapshot of |snapshot time unknown|From the cached live result of |cached live result \(time unknown\)/;

/** The app's own records (team roster, saved feedback): PostgreSQL is their source, not a copy of one. */
const LOCAL_APP_DATA = new Set(['postgres_team_members', 'postgres_sbi_records']);

/** A source answered from stored data: the Redis copy of a live result, or a PostgreSQL copy of one. */
function isPostgresSnapshot(p) {
  if (p.mode !== 'snapshot' || LOCAL_APP_DATA.has(p.dataSource)) return false;
  return p.dataSource === 'redis_cache' || String(p.dataSource || '').startsWith('postgres_');
}

/** True when a live result has something worth caching (not an empty or unavailable marker). */
function isCacheable(data) {
  if (!data || typeof data !== 'object' || data.error) return false;
  if (data.data_source === 'none' || data.data_source === 'empty') return false;
  return !data.data_availability || data.data_availability === 'ok';
}

/**
 * Adds snapshotAt / snapshotLabel to provenance entries served from PostgreSQL snapshots and,
 * when the tool's summary does not already say so, appends the snapshot time to it.
 * @returns {unknown} the summary to show
 */
export function labelSnapshots(provenance, summary) {
  const notes = [];
  for (const p of provenance) {
    if (!isPostgresSnapshot(p)) continue;
    p.snapshotAt = toSnapshotIso(p.asOf);
    p.snapshotLabel = p.dataSource === 'redis_cache' ? cachedResultLabel(p.asOf) : snapshotLabel(p.asOf);
    const note = `${p.snapshotLabel} (${p.dataSource}).`;
    if (!notes.includes(note)) notes.push(note);
  }
  if (typeof summary !== 'string' || notes.length === 0 || SNAPSHOT_LABEL_RE.test(summary)) return summary;
  return `${summary}\n\n${notes.map((n) => `> 🕒 ${n}`).join('\n')}`;
}

/**
 * Creates a 3-tier deterministic tool harness with feature flag checks and multi-source parallel execution.
 */
export function createDeterministicToolHarness({
  name,
  description,
  schema = commonHarnessSchema,
  featureFlagKey,
  mcpExecutors = {},
  directApiExecutors = {},
  dbCacheFallback = async () => ({}),
  computeMath = async (sourceResults) => sourceResults,
}) {
  const createdTool = tool(
    async (inputArgs) => {
      const toolSpan = createSpan(null, `tool_${name}`, inputArgs);
      const startTime = Date.now();
      const agentConfig = getAgentConfig() || {};
      const mcpConfig = getMcpConfig() || {};

      // 1. Feature Flag Check
      const rootFlagKey = `ENABLE_${featureFlagKey ? featureFlagKey.toUpperCase() : ''}_AGENT`;
      const isAgentEnabled = featureFlagKey
        ? agentConfig[featureFlagKey] !== false && config[rootFlagKey] !== false
        : true;

      if (featureFlagKey && !isAgentEnabled) {
        warn(`Deterministic Harness '${name}' bypassed: Feature flag '${rootFlagKey}' is disabled.`);
        const disabledResult = {
          status: 'DISABLED',
          message: `The '${name}' domain harness is currently disabled by system feature flags.`,
          data: null,
        };
        toolSpan.end({ output: disabledResult });
        return disabledResult;
      }

      const sources = Array.isArray(inputArgs.sources) && inputArgs.sources.length > 0 ? inputArgs.sources : ['default'];
      const mode = inputArgs.mode || 'ANALYZE';
      const fetchFreshData = inputArgs.fetch_fresh_data !== false;

      // Fast Exit for Conceptual Queries
      if (mode === 'CONCEPTUAL_ONLY') {
        const skippedResult = {
          status: 'SKIPPED',
          message: 'Conceptual mode requested. Tool execution skipped.',
          data: null,
        };
        toolSpan.end({ output: skippedResult });
        return skippedResult;
      }

      const sourceResults = {};
      let staleDataWarning = false;

      // 2. Parallel Multi-Source Execution (Tier 1 -> Tier 2 -> Tier 3)
      await Promise.all(
        sources.map(async (src) => {
          // Remap 'default' source to first available executor key
          const resolvedSrc = (src === 'default' && !mcpExecutors['default'] && !directApiExecutors['default'])
            ? (Object.keys(directApiExecutors)[0] || Object.keys(mcpExecutors)[0] || 'default')
            : src;

          let srcResult = null;
          let tierUsed = 'NONE';
          let cachedAt = null;

          if (fetchFreshData) {
            // TIER 1: MCP Client Adapter
            if (mcpExecutors[resolvedSrc] && typeof mcpExecutors[resolvedSrc] === 'function') {
              try {
                srcResult = await mcpExecutors[resolvedSrc](inputArgs);
                if (srcResult) tierUsed = 'TIER_1_MCP';
              } catch (err) {
                warn(`Harness '${name}' Tier 1 MCP failed for source '${resolvedSrc}': ${err.message}`);
              }
            }

            // TIER 2: Direct API / Secondary Executor Fallback
            if (!srcResult && directApiExecutors[resolvedSrc] && typeof directApiExecutors[resolvedSrc] === 'function') {
              try {
                srcResult = await directApiExecutors[resolvedSrc](inputArgs);
                if (srcResult) tierUsed = 'TIER_2_DIRECT_API';
              } catch (err) {
                warn(`Harness '${name}' Tier 2 Direct API failed for source '${resolvedSrc}': ${err.message}`);
              }
            }
          }

          // Keep a short-lived copy of usable live results (Redis, at most 5 minutes; ADR-010).
          if (srcResult && isCacheable(srcResult)) {
            background(`mcp.harness.${name}.cacheSave`, () => saveToolResult(name, resolvedSrc, inputArgs, srcResult));
          }

          // TIER 3: the cached live result, when the live call failed
          if (!srcResult) {
            const cached = await readToolResult(name, resolvedSrc, inputArgs);
            if (cached) {
              // Mark it so agents never present it as fresh: is_cached + when it was cached.
              srcResult = cached.data && typeof cached.data === 'object'
                ? { ...cached.data, is_cached: true, cached_at: cached.cachedAt }
                : cached.data;
              cachedAt = cached.cachedAt;
              tierUsed = REDIS_CACHE_TIER;
              staleDataWarning = true;
            }
          }

          // TIER 4: local data only (roster, saved feedback, built-in baseline) or an
          // "unavailable" marker. Never a snapshot of an external system.
          if (!srcResult) {
            try {
              srcResult = await dbCacheFallback(resolvedSrc, inputArgs);
              tierUsed = 'TIER_3_DB_CACHE';
              staleDataWarning = true;
            } catch (err) {
              error(`Harness '${name}' local fallback failed for source '${resolvedSrc}': ${err.message}`);
              srcResult = { error: err.message };
            }
          }

          sourceResults[src] = {
            data: srcResult,
            tierUsed,
            ...(cachedAt ? { cachedAt } : {}),
          };
        }),
      );

      // 3. Mathematical Computation & Report Preparation
      let finalPayload = {};
      let computeFailed = false;
      try {
        finalPayload = await computeMath(sourceResults, inputArgs);
      } catch (err) {
        computeFailed = true;
        error(`Harness '${name}' computeMath failed: ${err.message}`);
        finalPayload = { rawSources: sourceResults, error: err.message };
      }

      // 4. Provenance: where each source's data came from and how fresh it is.
      const provenance = Object.entries(sourceResults).map(([src, r]) => provenanceFor(src, r.tierUsed, r.data, { cachedAt: r.cachedAt }));
      const labelledSummary = labelSnapshots(provenance, finalPayload?.summary);
      if (!computeFailed && finalPayload && typeof finalPayload === 'object' && labelledSummary !== finalPayload.summary) {
        finalPayload.summary = labelledSummary;
      }
      const outcome = outcomeFrom(provenance, computeFailed);
      provenance.forEach((p) => {
        if (p.mode !== 'live') incCounter('tool_fallback_total', { tool: name, source: p.source, mode: p.mode }, 1, 'Tool sources served from snapshot or with no data');
      });
      incCounter('tool_result_total', { tool: name, outcome }, 1, 'Tool runs by outcome');

      const executionTimeMs = Date.now() - startTime;
      info(`Deterministic Harness '${name}' executed in ${executionTimeMs}ms (Mode: ${mode}, Sources: ${sources.join(',')})`);

      const resultPayload = {
        status: computeFailed ? 'FAILED' : 'SUCCESS',
        outcome,
        provenance,
        name,
        mode,
        staleDataWarning,
        executionTimeMs,
        sourcesExecuted: sources,
        data: finalPayload,
      };

      toolSpan.end({ output: resultPayload, metadata: { executionTimeMs } });

      return resultPayload;
    },
    {
      name,
      description,
      schema,
    },
  );

  createdTool.dbCacheFallback = dbCacheFallback;
  createdTool.mcpExecutors = mcpExecutors;
  createdTool.directApiExecutors = directApiExecutors;

  return createdTool;
}
