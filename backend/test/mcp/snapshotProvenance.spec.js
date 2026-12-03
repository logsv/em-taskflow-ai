import {
  createDeterministicToolHarness,
  formatSnapshotTime,
  snapshotLabel,
  newestSnapshotTime,
  toSnapshotIso,
} from '../../src/mcp/baseToolHarness.js';
import { createProvenanceNotice } from '../../src/agent/baseAgent.js';
import databaseService from '../../src/db/postgres.js';
import { doraMetricsTool } from '../../src/agent/doraAgent.js';
import { okrProgressTool } from '../../src/agent/okrAgent.js';
import { sprintRetroTool } from '../../src/agent/retroAgent.js';
import { sprintPlanTool } from '../../src/agent/sprintAgent.js';
import { roadmapAlignmentTool } from '../../src/agent/roadmapAgent.js';

const SNAP = '2026-11-28T14:02:37.000Z';

function snapshotHarness(fallbackData, summary = '### Report\n\nBody') {
  return createDeterministicToolHarness({
    name: 'snapshot_test_harness',
    description: 'test',
    mcpExecutors: { default: async () => null },
    dbCacheFallback: async () => fallbackData,
    computeMath: async () => ({ summary }),
  });
}

describe('PostgreSQL snapshot fallbacks carry the snapshot\'s own timestamp', () => {
  describe('helpers', () => {
    it('formats a row timestamp as "YYYY-MM-DD HH:MM UTC"', () => {
      expect(formatSnapshotTime(new Date(SNAP))).toBe('2026-11-28 14:02 UTC');
      expect(snapshotLabel(SNAP)).toBe('From the snapshot of 2026-11-28 14:02 UTC');
    });

    it('says "snapshot time unknown" when the row has no timestamp', () => {
      expect(formatSnapshotTime(null)).toBeNull();
      expect(snapshotLabel(undefined)).toContain('snapshot time unknown');
      expect(toSnapshotIso('not a date')).toBeNull();
    });

    it('picks the newest row timestamp', () => {
      expect(newestSnapshotTime([{ created_at: '2026-10-01T00:00:00Z' }, { created_at: SNAP }, {}])).toBe(SNAP);
      expect(newestSnapshotTime([{}], ['created_at'])).toBeNull();
    });

    it('createProvenanceNotice states when a cached live result was stored, never "now" or PostgreSQL', () => {
      expect(createProvenanceNotice(true, SNAP)).toContain('From the cached live result of 2026-11-28 14:02 UTC');
      expect(createProvenanceNotice(true, SNAP)).not.toContain('PostgreSQL');
      expect(createProvenanceNotice(true, null)).toContain('cached live result (time unknown)');
    });
  });

  describe('harness', () => {
    it('labels snapshot provenance and appends the snapshot time to the answer', async () => {
      const res = await snapshotHarness({ value: 3, data_source: 'postgres_sprint_analytics', synced_at: SNAP }).invoke({});
      const p = res.provenance[0];
      expect(p.mode).toBe('snapshot');
      expect(p.asOf).toBe(SNAP);
      expect(p.snapshotAt).toBe(SNAP);
      expect(p.snapshotLabel).toBe('From the snapshot of 2026-11-28 14:02 UTC');
      expect(res.data.summary).toContain('From the snapshot of 2026-11-28 14:02 UTC (postgres_sprint_analytics)');
    });

    it('says "snapshot time unknown" when the snapshot row has no timestamp', async () => {
      const res = await snapshotHarness({ value: 3, data_source: 'postgres_okr_tracker' }).invoke({});
      expect(res.provenance[0].snapshotAt).toBeNull();
      expect(res.provenance[0].snapshotLabel).toContain('snapshot time unknown');
      expect(res.data.summary).toContain('snapshot time unknown');
    });

    it('does not repeat a snapshot time the summary already states', async () => {
      const summary = `> ${snapshotLabel(SNAP)} stored in PostgreSQL.`;
      const res = await snapshotHarness({ data_source: 'postgres_dora_snapshots', synced_at: SNAP }, summary).invoke({});
      expect(res.data.summary).toBe(summary);
    });

    it('does not label empty or non-PostgreSQL fallbacks as snapshots', async () => {
      const empty = await snapshotHarness({ data_source: 'none', data_availability: 'no_data' }).invoke({});
      expect(empty.provenance[0].snapshotLabel).toBeUndefined();
      expect(empty.data.summary).not.toContain('snapshot');
      const baseline = await snapshotHarness({ source: 'builtin_baseline', synced_at: SNAP }).invoke({});
      expect(baseline.data.summary).not.toContain('snapshot');
    });
  });

  describe('agent dbCacheFallbacks report the row timestamp, never the current time', () => {
    it('okr uses the newest okr_tracker row, or null when rows have no timestamp', async () => {
      spyOn(databaseService, 'getOkrRecords').and.returnValues(
        Promise.resolve([{ id: 1, objective: 'o', key_result: 'k', target_value: 10, current_value: 5, created_at: SNAP }]),
        Promise.resolve([{ id: 1, objective: 'o', key_result: 'k', target_value: 10, current_value: 5 }]),
      );
      expect((await okrProgressTool.dbCacheFallback('default', { quarter: 'Q4' })).synced_at).toBe(SNAP);
      expect((await okrProgressTool.dbCacheFallback('default', { quarter: 'Q4' })).synced_at).toBeNull();
    });

    it('retro and sprint use the sprint_analytics rows', async () => {
      spyOn(databaseService, 'getTeamMembers').and.resolveTo([]);
      spyOn(databaseService, 'getSprintAnalytics').and.resolveTo([{ sprint_id: 's1', created_at: SNAP, retro_action_items: [] }]);
      expect((await sprintRetroTool.dbCacheFallback('default', {})).synced_at).toBe(SNAP);
      expect((await sprintPlanTool.dbCacheFallback('default', {})).synced_at).toBe(SNAP);
    });

    it('roadmap uses the OKR snapshot rows it counted', async () => {
      const method = databaseService.getOkrsByQuarter ? 'getOkrsByQuarter' : 'getOkrRecords';
      spyOn(databaseService, method).and.resolveTo([]);
      expect((await roadmapAlignmentTool.dbCacheFallback('default', { quarter: 'Q4' })).synced_at).toBeNull();
    });
  });
  describe('agent fallbacks read no snapshot table and claim no time (ADR-010)', () => {
    const SNAPSHOT_READS = ['getDoraSnapshots', 'getGithubIssues', 'getOkrRecords', 'getSprintAnalytics'];
    let reads;

    beforeEach(() => {
      reads = SNAPSHOT_READS.filter((m) => typeof databaseService[m] === 'function')
        .map((m) => spyOn(databaseService, m).and.resolveTo([{ created_at: SNAP }]));
      if (typeof databaseService.getOkrsByQuarter === 'function') reads.push(spyOn(databaseService, 'getOkrsByQuarter').and.resolveTo([{ created_at: SNAP }]));
    });

    const expectNoSnapshot = (data) => {
      expect(data.data_source).toBe('none');
      expect(data.synced_at).toBeUndefined();
      for (const r of reads) expect(r).not.toHaveBeenCalled();
    };

    it('dora', async () => expectNoSnapshot(await doraMetricsTool.dbCacheFallback('github', {})));
  });
});
