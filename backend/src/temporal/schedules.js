/**
 * Every recurring background job, as a Temporal schedule (ADR-014). Temporal is the only scheduler:
 * there are no setInterval jobs or host crons. The worker registers these at startup and starts
 * each one once, so a restart does not wait a full interval for fresh data.
 */
import { ScheduleAlreadyRunning } from '@temporalio/client';
import { getTemporalClient } from './client.js';
import { info, warn } from '../utils/logger.js';
import { recordHandledError } from '../core/safe.js';

export const SCHEDULE_TASK_QUEUE = 'team-sync-queue';

export const SCHEDULES = [
  {
    scheduleId: 'em-autonomous-audit-schedule',
    cron: '0 */4 * * *',
    workflowType: 'emAutonomousAuditWorkflow',
    args: { triggeredBy: 'CRON_4H' },
    startup: { workflowIdPrefix: 'em-audit', args: { triggeredBy: 'STARTUP' } },
  },
  {
    scheduleId: 'team-sync-schedule',
    cron: '0 */6 * * *',
    workflowType: 'teamAutoDiscoveryWorkflow',
    args: { triggeredBy: 'SCHEDULE_6H' },
    startup: { workflowIdPrefix: 'team-discovery-sync', args: { triggeredBy: 'STARTUP' } },
  },
  {
    scheduleId: 'session-cleanup-schedule',
    cron: '0 3 * * *',
    workflowType: 'sessionCleanupWorkflow',
    args: {},
    startup: { workflowIdPrefix: 'session-cleanup', args: {} },
  },
  {
    scheduleId: 'trace-retention-schedule',
    cron: '30 3 * * *',
    workflowType: 'traceRetentionWorkflow',
    args: {},
    startup: { workflowIdPrefix: 'trace-retention', args: {} },
  },
];

/** The schedule's note records its cron: Temporal stores cron expressions as calendars. */
const cronNote = (cron) => `cron: ${cron}`;

const isAlreadyExists = (err) => err instanceof ScheduleAlreadyRunning || /already (exists|running)/i.test(String(err?.message || ''));

function scheduleOptions(def) {
  return {
    spec: { cronExpressions: [def.cron] },
    action: { type: 'startWorkflow', workflowType: def.workflowType, taskQueue: SCHEDULE_TASK_QUEUE, args: [def.args] },
    policies: { overlap: 'SKIP' },
    state: { note: cronNote(def.cron) },
  };
}

/**
 * Create the schedule, or update it when its cron (or anything else in `def`) changed since it was
 * registered. Returns { status: CREATED | UPDATED | ALREADY_EXISTS | ERROR, scheduleId, cron }.
 */
export async function ensureSchedule(client, def) {
  const base = { scheduleId: def.scheduleId, cron: def.cron };
  const options = scheduleOptions(def);
  try {
    await client.schedule.create({ scheduleId: def.scheduleId, ...options });
    return { status: 'CREATED', ...base };
  } catch (err) {
    if (!isAlreadyExists(err)) {
      recordHandledError('temporal.schedules.create', err);
      return { status: 'ERROR', ...base, error: err.message };
    }
  }
  try {
    const handle = client.schedule.getHandle(def.scheduleId);
    const current = await handle.describe();
    if (current?.state?.note === options.state.note) return { status: 'ALREADY_EXISTS', ...base };
    await handle.update((prev) => ({
      ...prev,
      spec: options.spec,
      action: options.action,
      policies: { ...prev.policies, ...options.policies },
      state: { ...prev.state, note: options.state.note },
    }));
    return { status: 'UPDATED', ...base };
  } catch (err) {
    recordHandledError('temporal.schedules.update', err);
    return { status: 'ERROR', ...base, error: err.message };
  }
}

async function startOnce(client, def) {
  try {
    const handle = await client.workflow.start(def.workflowType, {
      taskQueue: SCHEDULE_TASK_QUEUE,
      args: [def.startup.args],
      workflowId: `${def.startup.workflowIdPrefix}-${Date.now()}`,
    });
    return { workflowId: handle.workflowId };
  } catch (err) {
    recordHandledError('temporal.schedules.startup', err);
    return null;
  }
}

/**
 * Register every schedule, then start each job once. Without Temporal nothing runs, and that is
 * logged: there is no in-process fallback.
 * @param {{ getClient?: Function, schedules?: object[] }} [deps] for tests
 */
export async function ensureSchedulesAndStartupRuns({ getClient = getTemporalClient, schedules = SCHEDULES } = {}) {
  const client = await getClient();
  if (!client) {
    warn({ module: 'temporalSchedules', action: 'ensureSchedules' }, 'Temporal unavailable: no schedules registered and no background jobs run');
    return { available: false, results: [] };
  }
  const results = [];
  for (const def of schedules) {
    const schedule = await ensureSchedule(client, def);
    const startup = await startOnce(client, def);
    results.push({ scheduleId: def.scheduleId, schedule: schedule.status, startupWorkflowId: startup?.workflowId || null });
  }
  info({ module: 'temporalSchedules', action: 'ensureSchedules', results }, 'Registered Temporal schedules and started startup runs');
  return { available: true, results };
}

/**
 * Last and next run of a schedule, for Admin. Null when Temporal is unavailable.
 * @returns {Promise<{ scheduleId, lastRunAt, lastWorkflowId, nextRunAt, paused } | null>}
 */
export async function describeSchedule(scheduleId, { getClient = getTemporalClient } = {}) {
  const client = await getClient();
  if (!client) return null;
  const d = await client.schedule.getHandle(scheduleId).describe();
  const last = d?.info?.recentActions?.at(-1);
  return {
    scheduleId,
    lastRunAt: last?.takenAt ? new Date(last.takenAt).toISOString() : null,
    lastWorkflowId: last?.action?.workflow?.workflowId || null,
    nextRunAt: d?.info?.nextActionTimes?.[0] ? new Date(d.info.nextActionTimes[0]).toISOString() : null,
    paused: Boolean(d?.state?.paused),
  };
}
