import { addCheck, recordHealthCheck, readHealthHistory, summariseHealth } from '../../src/cache/healthHistory.js';
import { setToolResultCacheClientForTests } from '../../src/cache/toolResultCache.js';

const MINUTE = 60000;
const start = Date.parse('2026-12-26T10:00:00Z');
const run = (checks, history = { days: {}, outages: [], lastAt: null }) => checks.reduce((h, [minute, up]) => addCheck(h, up, start + minute * MINUTE), history);

describe('healthHistory', () => {
  it('works out availability and one outage from first failure to recovery', () => {
    const res = summariseHealth(run([[0, true], [1, false], [2, false], [3, true]]));
    expect(res).toEqual({ checks: 4, availabilityPct: 50, outages: [{ start: '2026-12-26T10:01:00.000Z', end: '2026-12-26T10:03:00.000Z' }] });
  });

  it('does not count time without checks, nor an outage whose end nobody saw', () => {
    const res = summariseHealth(run([[0, true], [1, false], [600, true]]));
    expect(res.checks).toBe(3);
    expect(res.outages).toEqual([]);
  });

  it('drops days older than 30 days', () => {
    const res = summariseHealth(run([[0, false], [1, true], [40 * 24 * 60, true]]));
    expect(res).toEqual({ checks: 1, availabilityPct: 100, outages: [] });
  });

  it('has no figure without checks, and saves nothing without Redis', async () => {
    expect(summariseHealth({ days: {}, outages: [] }).availabilityPct).toBeNull();
    setToolResultCacheClientForTests(null);
    expect(await recordHealthCheck(true)).toBeFalse();
    expect(await readHealthHistory()).toBeNull();
    setToolResultCacheClientForTests(undefined);
  });
});
