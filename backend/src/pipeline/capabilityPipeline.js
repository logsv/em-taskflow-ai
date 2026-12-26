/**
 * Capability pipeline: Plan (router domains) → Execute (capability tools, in parallel) →
 * Verify (every requested domain ran and returned data) → Compose (deterministic draft from tool
 * summaries). agentService then hands the draft and the tool data to the summary agent
 * (agent/summaryAgent.js, ADR-011), which writes the final answer; any figure it cannot back with
 * this evidence sends the answer back to this draft.
 *
 * Nothing is silently dropped: a tool that failed or returned no data is listed in the answer
 * with its reason, and when nothing succeeded the pipeline abstains instead of guessing.
 */
import { resolveDomains } from '../capabilities/registry.js';
import { detectTarget, isListQuery } from '../capabilities/targets.js';
import { resolveTimeWindow, timeWindowNote } from '../capabilities/timeWindow.js';
import { runForTeam } from '../agent/teamReport.js';
import { incCounter } from '../core/metrics.js';
import { classifyError } from '../core/errors.js';
import { warn } from '../utils/logger.js';

export const DEFAULT_TOOL_TIMEOUT_MS = 90_000;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { name: 'TimeoutError' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Execute the capability tools for the planned domains.
 * @returns {Promise<Array<{capabilityId, capabilityTitle, domain, toolName, status, data, provenance, outcome, error, durationMs}>>}
 */
export async function executeCapabilities(query, domains, ctx = {}) {
  const planned = resolveDomains(domains);
  const mode = isListQuery(query) ? 'LIST_RAW' : null;
  const target = detectTarget(query);
  const timeoutMs = ctx.toolTimeoutMs || DEFAULT_TOOL_TIMEOUT_MS;
  const timeWindow = ctx.timeWindow === undefined ? resolveTimeWindow(query) : ctx.timeWindow;

  return Promise.all(planned.map(async (p) => {
    const started = Date.now();
    const base = { capabilityId: p.capabilityId, capabilityTitle: p.capabilityTitle, domain: p.domain, toolName: p.tool.name };
    try {
      const forTeam = !!ctx.team && !!p.team?.accepts(query);
      const input = forTeam ? p.team.input : (await p.input?.(query, ctx)) || {};
      const args = {
        ...(acceptsValue(p.tool, 'target', target) ? { target } : {}),
        fetch_fresh_data: true,
        ...(timeWindow && acceptsTimeWindow(p.tool) ? { time_window: timeWindow.window } : {}),
        ...input,
        ...(mode && !forTeam && acceptsValue(p.tool, 'mode', mode) ? { mode } : {}),
      };
      const invoke = (toolArgs, ms) => withTimeout(Promise.resolve(p.tool.invoke(toolArgs)), ms, p.tool.name);
      const result = forTeam
        ? await runForTeam({ run: (id, ms) => invoke({ ...args, engineer_id: id }, ms), report: p.team.report, team: ctx.team, timeoutMs })
        : await invoke(args, timeoutMs);
      const status = result?.status || 'UNKNOWN';
      incCounter('capability_runs_total', { capability: p.capabilityId, domain: p.domain, status }, 1, 'Capability tool runs by status');
      return {
        ...base,
        status,
        data: result?.data || null,
        provenance: Array.isArray(result?.provenance) ? result.provenance : [],
        outcome: result?.outcome || null,
        staleData: !!result?.staleDataWarning,
        timeWindow: args.time_window || null,
        error: status === 'SUCCESS' ? null : (result?.error || result?.data?.message || null),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const code = err?.name === 'TimeoutError' ? 'TOOL_TIMEOUT' : classifyError(err).code;
      incCounter('capability_runs_total', { capability: p.capabilityId, domain: p.domain, status: 'FAILED' }, 1, 'Capability tool runs by status');
      warn({ module: 'capabilityPipeline', tool: p.tool.name, code, err: err?.message }, 'Capability tool failed');
      return { ...base, status: 'FAILED', data: null, provenance: [], outcome: null, staleData: false, error: `${code}: ${err?.message || 'failed'}`, durationMs: Date.now() - started };
    }
  }));
}

function schemaShape(tool) {
  return tool?.schema?.shape || tool?.schema?._def?.shape?.();
}

/** True when the tool's input schema has a `time_window` field (zod object shape). */
export function acceptsTimeWindow(tool) {
  const shape = schemaShape(tool);
  return !!shape && Object.prototype.hasOwnProperty.call(shape, 'time_window');
}

/**
 * True when the tool's own schema field accepts `value`. Each tool has its own `target` / `mode`
 * enum; a query-derived value outside it is left out so the schema default ('ALL') applies.
 */
export function acceptsValue(tool, field, value) {
  const fieldSchema = schemaShape(tool)?.[field];
  return typeof fieldSchema?.safeParse === 'function' && fieldSchema.safeParse(value).success;
}

/** A sprint plan with neither capacity nor velocity measured has nothing to plan from (E2E S7). */
function sprintWithoutData(run) {
  const m = run.domain === 'sprint' ? run.data?.capacity_metrics : null;
  if (!m) return false;
  const measured = (x) => typeof x === 'number' && Number.isFinite(x);
  return !measured(m.net_capacity_hours) && !measured(m.rolling_avg_velocity_points);
}

/** A run counts as grounded when it succeeded and produced something to show. */
function isUsable(run) {
  return run.status === 'SUCCESS' && !!run.data?.summary && !sprintWithoutData(run);
}

function failureOf(run) {
  if (run.status === 'SUCCESS' && sprintWithoutData(run)) {
    const gaps = Array.isArray(run.data?.data_gaps) ? run.data.data_gaps : [];
    return { domain: run.domain, tool: run.toolName, status: 'NO_DATA', error: gaps.length > 0 ? gaps.join('; ') : 'no capacity or velocity data' };
  }
  return { domain: run.domain, tool: run.toolName, status: run.status, error: run.error };
}

/** Check the runs against the plan. */
export function verifyRuns(runs, requestedDomains = []) {
  const ran = new Set(runs.map((r) => r.domain));
  const usable = runs.filter(isUsable);
  const failed = runs.filter((r) => !isUsable(r));
  const capabilityRequested = resolveDomains(requestedDomains).map((p) => p.domain);
  const missingDomains = capabilityRequested.filter((d) => !ran.has(d));
  return {
    grounded: usable.length > 0,
    complete: failed.length === 0 && missingDomains.length === 0,
    usableDomains: usable.map((r) => r.domain),
    failed: failed.map(failureOf),
    missingDomains,
    staleDomains: runs.filter((r) => r.staleData).map((r) => r.domain),
    // What "stale" meant for each domain, read from its per-source provenance: a cached live
    // result (Redis, at most 5 minutes old, ADR-010) or no data at all. Local app data (roster,
    // saved feedback) is neither and gets no note.
    cachedDomains: runs.filter((r) => r.staleData && hasProvenance(r, isCachedLive)).map((r) => r.domain),
    unavailableDomains: runs.filter((r) => r.staleData && hasProvenance(r, (p) => p.mode === 'none')).map((r) => r.domain),
  };
}

const isCachedLive = (p) => p.mode === 'snapshot' && p.dataSource === 'redis_cache';
const hasProvenance = (run, test) => (Array.isArray(run.provenance) ? run.provenance : []).some(test);

/** Deterministic answer from tool summaries, with failures listed, or an abstention. */
export function composeAnswer(runs, verification, notes = []) {
  const parts = runs.filter(isUsable).map((r) => r.data.summary);
  if (parts.length > 0) for (const n of notes.filter(Boolean)) parts.unshift(`> ${n}`);
  if (verification.failed.length > 0) {
    const lines = verification.failed.map((f) => `- **${f.domain}** (${f.tool}): ${f.status}${f.error ? ` (${String(f.error).slice(0, 160)})` : ''}`);
    const heading = parts.length > 0 ? '#### Not included: these sources returned no usable data' : '#### I could not get data for this request';
    parts.push(`${heading}\n${lines.join('\n')}\n\nCheck the integration in Admin, Settings, then ask again. Nothing above was estimated to fill the gap.`);
  }
  const cached = verification.cachedDomains || [];
  const unavailable = verification.unavailableDomains || [];
  if (cached.length > 0) {
    parts.push(`> Some figures are from a cached live result (up to 5 minutes old): ${cached.join(', ')}.`);
  }
  if (unavailable.length > 0) {
    parts.push(`> Not available right now: ${unavailable.join(', ')}.`);
  }
  return parts.join('\n\n');
}

/**
 * Run the full pipeline for the capability domains of a routing plan.
 * Returns null when the plan contains no capability domain (the caller handles RAG / direct / integrations).
 * Mutates `decision` with toolsUsed, provenance, capabilities and verification.
 */
export async function runCapabilityPipeline(query, routingPlan, decision, ctx = {}) {
  const domains = Array.isArray(routingPlan?.domains) ? routingPlan.domains : [];
  if (resolveDomains(domains).length === 0) return null;

  const timeWindow = ctx.timeWindow === undefined ? resolveTimeWindow(query) : ctx.timeWindow;
  const runs = await executeCapabilities(query, domains, { ...ctx, timeWindow });
  const verification = verifyRuns(runs, domains);
  const usedWindow = timeWindow && runs.some((r) => r.timeWindow);
  if (usedWindow) decision.timeWindow = { requested: timeWindow.phrase, days: timeWindow.days, measured: timeWindow.window, exact: timeWindow.exact };

  decision.toolsUsed = Array.from(new Set([...(decision.toolsUsed || []), ...runs.map((r) => r.toolName)]));
  decision.provenance = [...(decision.provenance || []), ...runs.flatMap((r) => r.provenance.map((p) => ({ ...p, domain: r.domain })))];
  decision.capabilities = Array.from(new Set(runs.map((r) => r.capabilityId)));
  decision.verification = verification;
  decision.selectedPath = verification.grounded ? 'capability-pipeline' : 'capability-pipeline-abstained';
  for (const f of verification.failed) decision.reasons.push(`capability_tool_${f.status.toLowerCase()}:${f.tool}`);
  incCounter('capability_pipeline_total', { outcome: verification.grounded ? (verification.complete ? 'complete' : 'partial') : 'abstained' }, 1, 'Capability pipeline answers by outcome');

  return { answer: composeAnswer(runs, verification, [usedWindow ? timeWindowNote(timeWindow) : null]), sources: [], runs, verification };
}
