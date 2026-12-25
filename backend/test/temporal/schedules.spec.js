import { ScheduleAlreadyRunning } from '@temporalio/client';
import { SCHEDULES, ensureSchedule, ensureSchedulesAndStartupRuns, describeSchedule } from '../../src/temporal/schedules.js';

/** In-memory stand-in for the Temporal client: schedules by id, started workflows in order. */
function fakeClient({ existing = {}, createError = null } = {}) {
  const schedules = { ...existing };
  const started = [];
  const updates = [];
  return {
    schedules,
    started,
    updates,
    schedule: {
      create: jasmine.createSpy('create').and.callFake(async (opts) => {
        if (createError) throw createError;
        if (schedules[opts.scheduleId]) throw new ScheduleAlreadyRunning('Schedule already exists and is running', opts.scheduleId);
        schedules[opts.scheduleId] = opts;
      }),
      getHandle: (id) => ({
        describe: async () => schedules[id],
        update: async (fn) => {
          schedules[id] = fn(schedules[id]);
          updates.push(id);
        },
      }),
    },
    workflow: {
      start: jasmine.createSpy('start').and.callFake(async (type, opts) => {
        started.push({ type, ...opts });
        return { workflowId: opts.workflowId };
      }),
    },
  };
}

describe('Temporal schedules (ADR-014: Temporal is the only scheduler)', () => {
  it('registers the audit, team sync, session cleanup and trace retention schedules, and starts each job once', async () => {
    const client = fakeClient();
    const res = await ensureSchedulesAndStartupRuns({ getClient: async () => client });

    expect(res.available).toBeTrue();
    expect(Object.keys(client.schedules).sort()).toEqual(['em-autonomous-audit-schedule', 'session-cleanup-schedule', 'team-sync-schedule', 'trace-retention-schedule']);
    const audit = client.schedules['em-autonomous-audit-schedule'];
    expect(audit.spec.cronExpressions).toEqual(['0 */4 * * *']);
    expect(audit.action).toEqual(jasmine.objectContaining({ workflowType: 'emAutonomousAuditWorkflow', taskQueue: 'team-sync-queue', args: [{ triggeredBy: 'CRON_4H' }] }));
    expect(audit.policies.overlap).toBe('SKIP');
    expect(client.schedules['team-sync-schedule'].spec.cronExpressions).toEqual(['0 */6 * * *']);
    expect(client.schedules['team-sync-schedule'].action.workflowType).toBe('teamAutoDiscoveryWorkflow');
    expect(client.schedules['session-cleanup-schedule'].action.workflowType).toBe('sessionCleanupWorkflow');

    expect(client.started.map((s) => s.type)).toEqual(['emAutonomousAuditWorkflow', 'teamAutoDiscoveryWorkflow', 'sessionCleanupWorkflow', 'traceRetentionWorkflow']);
    expect(client.started[0].args).toEqual([{ triggeredBy: 'STARTUP' }]);
    expect(client.started[0].workflowId).toMatch(/^em-audit-\d+$/);
    expect(res.results.map((r) => r.schedule)).toEqual(['CREATED', 'CREATED', 'CREATED', 'CREATED']);
  });

  it('leaves a schedule alone when it already has the same cron', async () => {
    const client = fakeClient();
    await ensureSchedule(client, SCHEDULES[0]);
    const res = await ensureSchedule(client, SCHEDULES[0]);
    expect(res.status).toBe('ALREADY_EXISTS');
    expect(client.updates).toEqual([]);
  });

  it('updates a schedule whose cron changed instead of keeping the old one', async () => {
    const client = fakeClient();
    await ensureSchedule(client, SCHEDULES[1]);
    const res = await ensureSchedule(client, { ...SCHEDULES[1], cron: '0 */2 * * *' });
    expect(res.status).toBe('UPDATED');
    expect(client.schedules['team-sync-schedule'].spec.cronExpressions).toEqual(['0 */2 * * *']);
    expect(client.schedules['team-sync-schedule'].state.note).toBe('cron: 0 */2 * * *');
  });

  it('updates a schedule registered before its cron was recorded (no note)', async () => {
    const client = fakeClient({ existing: { 'em-autonomous-audit-schedule': { spec: { cronExpressions: ['0 */4 * * *'] }, action: {}, policies: {}, state: {} } } });
    const res = await ensureSchedule(client, SCHEDULES[0]);
    expect(res.status).toBe('UPDATED');
    expect(client.schedules['em-autonomous-audit-schedule'].state.note).toBe('cron: 0 */4 * * *');
  });

  it('reports a schedule that could not be registered and still registers and starts the others', async () => {
    const client = fakeClient({ createError: new Error('namespace not found') });
    const res = await ensureSchedulesAndStartupRuns({ getClient: async () => client });
    expect(res.results.map((r) => r.schedule)).toEqual(['ERROR', 'ERROR', 'ERROR', 'ERROR']);
    expect(client.started.length).toBe(4);
  });

  it('runs nothing and says so when Temporal is unavailable (no in-process fallback)', async () => {
    const res = await ensureSchedulesAndStartupRuns({ getClient: async () => null });
    expect(res).toEqual({ available: false, results: [] });
  });

  it('describes the last and next run of a schedule for Admin', async () => {
    const client = fakeClient({
      existing: {
        'team-sync-schedule': {
          state: { paused: false },
          info: {
            recentActions: [{ takenAt: new Date('2026-12-12T06:00:00Z'), action: { workflow: { workflowId: 'team-sync-schedule-wf-1' } } }],
            nextActionTimes: [new Date('2026-12-12T12:00:00Z')],
          },
        },
      },
    });
    const res = await describeSchedule('team-sync-schedule', { getClient: async () => client });
    expect(res).toEqual({
      scheduleId: 'team-sync-schedule',
      lastRunAt: '2026-12-12T06:00:00.000Z',
      lastWorkflowId: 'team-sync-schedule-wf-1',
      nextRunAt: '2026-12-12T12:00:00.000Z',
      paused: false,
    });
    expect(await describeSchedule('team-sync-schedule', { getClient: async () => null })).toBeNull();
  });
});
