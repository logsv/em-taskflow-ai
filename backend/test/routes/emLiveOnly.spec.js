import express from 'express';
import supertest from 'supertest';
import emRouter from '../../src/routes/v1/em.js';
import chatRouter from '../../src/routes/v1/chat.js';
import databaseService from '../../src/db/postgres.js';

/** ADR-010: DORA, sprint, OKR and GitHub issue snapshots are neither served nor written. */
describe('EM metrics and GitHub sync routes without PostgreSQL snapshots', () => {
  let request;
  let reads;

  beforeEach(() => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', emRouter);
    app.use('/api/v1', chatRouter);
    request = supertest(app);
    reads = ['getDoraSnapshots', 'getSprintAnalytics', 'getOkrRecords', 'getGithubIssues', 'getGithubSyncMetadata']
      .filter((m) => typeof databaseService[m] === 'function')
      .map((m) => spyOn(databaseService, m).and.resolveTo([{ lead_time_hours: 20 }]));
  });

  afterEach(() => {
    for (const r of reads) expect(r).not.toHaveBeenCalled();
  });

  it('GET /em/dora serves the latest audit with its time and the reason for each gap', async () => {
    spyOn(databaseService, 'getLatestAuditRun').and.resolveTo({
      id: 61,
      createdAt: '2026-12-26T08:34:08.896Z',
      doraSummary: { measured: true, deploymentFrequency: 13.07, leadTimeHours: 20.71, changeFailureRate: 0, mttrHours: null, codeChurnPct: 4.2, notes: { mttr: 'No incidents.' } },
    });
    const { body } = await request.get('/api/v1/em/dora');
    expect(body.rating).toBe('HIGH'); // ELITE needs MTTR too
    expect(body.snapshot_at).toBe('2026-12-26T08:34:08.896Z');
    expect(body.metrics.deployment_frequency.value).toBe('13.07 / week');
    expect(body.metrics.code_churn_rate.value).toBe('4.2%');
    expect(body.metrics.mttr).toEqual(jasmine.objectContaining({ value: null, note: 'No incidents.' }));
  });

  it('GET /em/dora reports every metric as not measured before the first audit', async () => {
    spyOn(databaseService, 'getLatestAuditRun').and.resolveTo(null);
    const res = await request.get('/api/v1/em/dora');
    expect(res.status).toBe(200);
    expect(res.body.measured).toBe(false);
    expect(res.body.lead_time_hours).toBeNull();
    expect(res.body.data_availability).toBe('not_stored');
  });

  it('GET /em/sprints and /em/okrs report not measured', async () => {
    const sprints = await request.get('/api/v1/em/sprints');
    expect(sprints.body).toEqual(jasmine.objectContaining({ measured: false, committed_points: null, data_availability: 'not_stored' }));
    const okrs = await request.get('/api/v1/em/okrs?quarter=Q3');
    expect(okrs.body).toEqual(jasmine.objectContaining({ quarter: 'Q3', measured: false, objectives: [], data_availability: 'not_stored' }));
  });

  it('POST /github/sync writes nothing and says sync is off', async () => {
    const write = spyOn(databaseService, 'upsertGithubIssues').and.resolveTo(1);
    const res = await request.post('/api/v1/github/sync').send({ repo: 'acme/web' });
    expect(res.body).toEqual(jasmine.objectContaining({ success: false, disabled: true, dbSavedCount: 0 }));
    expect(res.body.error).toContain('GitHub sync is turned off');
    expect(write).not.toHaveBeenCalled();
    const status = await request.get('/api/v1/github/sync-status');
    expect(status.body.postgresql).toEqual(jasmine.objectContaining({ count: 0, lastSyncedAt: null, disabled: true }));
  });
});
