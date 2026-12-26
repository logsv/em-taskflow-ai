import databaseService from '../../src/db/postgres.js';
import { AUDIT_METRICS_KEY, readAuditMetrics, saveAuditMetrics } from '../../src/cache/auditMetricsCache.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';

describe('auditMetricsCache', () => {
  let entries;
  beforeEach(() => {
    entries = new Map();
    setToolResultCacheClientForTests({ get: async (k) => entries.get(k) ?? null, set: async (k, v) => { entries.set(k, v); } });
    spyOn(databaseService, 'getLatestAuditRun').and.resolveTo({ id: 1 });
  });
  afterEach(() => setToolResultCacheClientForTests(undefined));

  it('serves the newest saved audit without its text', async () => {
    await saveAuditMetrics({ id: 2, healthScore: 80 });
    await saveAuditMetrics({ id: 3, healthScore: 90, summaryMarkdown: 'long' });
    expect(await readAuditMetrics()).toEqual({ id: 3, healthScore: 90 });
    expect(databaseService.getLatestAuditRun).not.toHaveBeenCalled();
  });

  it('reads the stored audit run when Redis is empty, broken or down', async () => {
    expect(await readAuditMetrics()).toEqual({ id: 1 });
    entries.set(AUDIT_METRICS_KEY, '{');
    expect(await readAuditMetrics()).toEqual({ id: 1 });
    setToolResultCacheClientForTests(null);
    expect(await saveAuditMetrics({ id: 4 })).toBeFalse();
    expect(await readAuditMetrics()).toEqual({ id: 1 });
  });
});
