/**
 * Risk storage against a real PostgreSQL (migration 010). Runs when TEST_DATABASE_URL is set (CI
 * sets it), in its own schema, which it creates and drops. Skipped, not passed, without a database.
 */
import pg from 'pg';
import db from '../../src/db/postgres.js';
import { runMigrations } from '../../src/db/migrator.js';

const baseUrl = process.env.TEST_DATABASE_URL;
const SCHEMA = 'risks_it';

describe('Risk storage (integration)', () => {
  let pool;
  let saved;
  const risk = (over = {}) => ({ riskKey: 'stalled_pr:https://g/7', rule: 'stalled_pr', recordId: '#7', recordUrl: 'https://g/7', title: 'Feature', ownerName: 'sam', figures: { hours_open: 30 }, readAt: '2026-12-27T10:00:00.000Z', ...over });

  beforeAll(async () => {
    if (!baseUrl) return;
    const admin = new pg.Client({ connectionString: baseUrl });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA};`);
    await admin.end();
    pool = new pg.Pool({ connectionString: baseUrl, max: 2, options: `-c search_path=${SCHEMA}` });
    await runMigrations(pool);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
    await pool.end();
  });

  beforeEach(function () {
    if (!baseUrl) {
      pending('TEST_DATABASE_URL not set');
      return;
    }
    saved = { pool: db.pool, initialized: db.initialized };
    Object.assign(db, { pool, initialized: true });
  });

  afterEach(() => { if (saved) Object.assign(db, saved); });

  it('keeps one row per open problem, its decision and its outcome', async () => {
    const first = await db.saveFoundRisk(risk());
    const again = await db.saveFoundRisk(risk({ figures: { hours_open: 34 } }));
    expect(again.id).toBe(first.id);
    expect(again.figures).toEqual({ hours_open: 34 });

    await db.saveRiskFinding(first.id, { causeFound: false, records: [] });
    await db.saveRiskProposal(first.id, { workflowId: 'risk-nudge-1', channel: '#team', draftMessage: 'Hi' });
    await db.saveRiskDecision(first.id, { decision: 'EDITED', decidedBy: 'EM', sentMessage: 'Hello', nudgeStatus: 'SENT' });
    await db.setRiskOutcome(first.id, 'NOT_CHECKED');
    expect((await db.listOpenRisks()).map((r) => r.outcome)).toEqual(['NOT_CHECKED']);
    await db.setRiskOutcome(first.id, 'CLEARED');
    expect(await db.listOpenRisks()).toEqual([]);
    expect(await db.getRisk(first.id)).toEqual(jasmine.objectContaining({
      outcome: 'CLEARED', decision: 'EDITED', decidedBy: 'EM', channel: '#team', draftMessage: 'Hi', sentMessage: 'Hello', nudgeStatus: 'SENT', finding: { causeFound: false, records: [] },
    }));

    const back = await db.saveFoundRisk(risk());
    expect(back.id).not.toBe(first.id);
    expect(back.decision).toBeNull();
    expect((await db.listRisks()).map((r) => r.id)).toEqual([back.id, first.id]);
  });
});
