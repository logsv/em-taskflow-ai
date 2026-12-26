/**
 * DORA metrics from rows with snake_case columns. Measured values only.
 */
import { evaluateDoraTier } from '../utils/doraMetrics.js';

const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function tierFor(value, eliteMax, highMax) {
  if (value === null) return null;
  if (value <= eliteMax) return 'ELITE';
  if (value <= highMax) return 'HIGH';
  return 'MEDIUM';
}

function deltaPct(current, previous) {
  if (current === null || previous === null || previous === 0) return null;
  const pct = ((current - previous) / Math.abs(previous)) * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

/** Delivery figures beside the four DORA metrics. They have no DORA tier of their own. */
const DELIVERY_METRICS = {
  availability_slo: { column: 'availability_pct', suffix: '%', name: 'Operational Availability (SLO)', unit: '%', benchmark: 'Target ≥ 99.90%', description: 'Share of the one-minute backend health checks of the last 30 days that passed.' },
  pr_cycle_time: { column: 'pr_review_hours', suffix: 'h', name: 'PR Review Cycle Time', unit: 'hours', benchmark: '< 8 Hours SLA', description: 'Time from opening a pull request to its first review, or to its merge by the author or a team member.' },
  sprint_predictability: { column: 'sprint_done_pct', suffix: '%', name: 'Sprint Predictability', unit: '%', benchmark: 'Target ≥ 85%', description: 'Share of sprint issues that are done. The note says which issues were counted.' },
  code_churn_rate: { column: 'code_churn_pct', suffix: '%', name: 'Code Churn / Rework Rate', unit: '%', benchmark: '< 10% Risk Limit', description: 'Share of merged lines that a later pull request removed or rewrote within 21 days.' },
};

/** Overall tier. Elite needs all four metrics, so without MTTR the best tier is High. */
function overallTier({ df, lt, cfr, mttr }) {
  if ([df, lt, cfr].includes(null)) return null;
  const tier = evaluateDoraTier({ deploymentFrequencyWeeks: df, averageLeadTimeHours: lt, changeFailureRatePct: cfr, mttrHours: mttr ?? undefined });
  return tier === 'ELITE' && mttr === null ? 'HIGH' : tier;
}

/**
 * Build the DORA response from stored snapshots (newest first). Only measured values are
 * returned; anything without data is null with status NO_DATA / NOT_MEASURED. Trends compare
 * the latest snapshot with the previous one and are null when there is no previous snapshot.
 */
export function buildDoraResponse(snapshots = [], teamId = null) {
  const [latest, previous] = Array.isArray(snapshots) ? snapshots : [];
  const cur = {
    df: num(latest?.deployment_frequency),
    lt: num(latest?.lead_time_hours),
    cfr: num(latest?.change_failure_rate),
    mttr: num(latest?.mttr_hours),
  };
  const prev = {
    df: num(previous?.deployment_frequency),
    lt: num(previous?.lead_time_hours),
    cfr: num(previous?.change_failure_rate),
    mttr: num(previous?.mttr_hours),
  };
  const measured = (v, render, status) => (v === null
    ? { value: null, numeric: null, status: 'NO_DATA', tier: null, trend: null }
    : { value: render(v), numeric: v, status, tier: status ? status[0] + status.slice(1).toLowerCase() : null });

  const df = measured(cur.df, (v) => `${v} / week`, cur.df === null ? null : (cur.df >= 7 ? 'ELITE' : cur.df >= 1 ? 'HIGH' : 'MEDIUM'));
  const lt = measured(cur.lt, (v) => `${v}h`, tierFor(cur.lt, 24, 168));
  const cfr = measured(cur.cfr, (v) => `${v}%`, tierFor(cur.cfr, 5, 15));
  const mttr = measured(cur.mttr, (v) => `${v}h`, tierFor(cur.mttr, 2, 24));
  if (df.numeric !== null) df.trend = deltaPct(cur.df, prev.df);
  if (lt.numeric !== null) lt.trend = deltaPct(cur.lt, prev.lt);
  if (cfr.numeric !== null) cfr.trend = deltaPct(cur.cfr, prev.cfr);
  if (mttr.numeric !== null) mttr.trend = deltaPct(cur.mttr, prev.mttr);

  const rating = overallTier(cur);

  const metrics = {
    deployment_frequency: { name: 'Deployment Frequency', unit: 'deploys/week', benchmark: 'Daily to Weekly', description: 'Frequency of successful production releases', ...df },
    lead_time: { name: 'Lead Time for Changes', unit: 'hours', benchmark: '< 24 Hours SLA', description: 'Code commit to production delivery turnaround time', ...lt },
    change_failure_rate: { name: 'Change Failure Rate', unit: '%', benchmark: '< 5% Target', description: 'Percentage of releases requiring hotfixes or rollbacks', ...cfr },
    mttr: { name: 'Mean Time to Recovery (MTTR)', unit: 'hours', benchmark: '< 2 Hours SLA', description: 'Time elapsed to restore healthy state after an incident', ...mttr },
  };
  for (const [key, { column, suffix, ...meta }] of Object.entries(DELIVERY_METRICS)) {
    const v = num(latest?.[column]);
    metrics[key] = { ...meta, value: v === null ? null : `${v}${suffix}`, numeric: v, status: v === null ? 'NOT_MEASURED' : 'MEASURED', tier: null, trend: null };
  }
  // What a figure is based on, or why it is missing.
  for (const [key, note] of Object.entries(latest?.notes || {})) {
    if (metrics[key] && note) metrics[key].note = note;
  }

  return {
    measured: !!latest,
    rating,
    period: latest ? { start: latest.period_start ?? null, end: latest.period_end ?? null } : null,
    team_id: teamId || latest?.team_id || null,
    snapshot_at: latest?.created_at ?? null,
    deployment_frequency: cur.df === null ? null : `${cur.df} deploys/week`,
    lead_time_hours: cur.lt,
    change_failure_rate_pct: cur.cfr,
    mttr_hours: cur.mttr,
    metrics,
    benchmarks: { standard: 'Google Cloud DORA 2024 / Accelerate State of DevOps', maturity_tier: rating },
    ...(latest ? {} : { message: 'No DORA snapshot stored yet. Run a team sync or ask the DORA capability to compute one.' }),
  };
}

/** The DORA response for an audit run (null when none has run), stamped with the audit time. */
export function doraResponseFromAudit(run, teamId = null) {
  const d = run?.doraSummary;
  if (!d?.measured) {
    return {
      ...buildDoraResponse([], teamId),
      data_availability: run ? 'live_data_unavailable' : 'not_stored',
      message: run ? 'The last audit could not read GitHub. Check the GitHub connection and run the audit again.' : 'No audit has run yet. Run an audit to measure these figures.',
    };
  }
  return {
    ...buildDoraResponse([{
      deployment_frequency: d.deploymentFrequency,
      lead_time_hours: d.leadTimeHours,
      change_failure_rate: d.changeFailureRate,
      mttr_hours: d.mttrHours,
      availability_pct: d.availabilityPct,
      pr_review_hours: d.prReviewHours,
      code_churn_pct: d.codeChurnPct,
      sprint_done_pct: run.sprintOkrSummary?.sprintDonePct,
      notes: { ...d.notes, sprint_predictability: run.sprintOkrSummary?.sprintDoneNote },
      created_at: run.createdAt,
    }], teamId),
    data_availability: 'audit',
  };
}
