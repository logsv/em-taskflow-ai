import { doraMetricsTool, createDoraAgent } from '../../src/agent/doraAgent.js';
import { deliveryBottlenecksTool, createDeliveryAgent } from '../../src/agent/deliveryAgent.js';
import databaseService from '../../src/db/postgres.js';
import { setToolResultCacheClientForTests, toolResultKey } from '../../src/cache/toolResultCache.js';

describe('Phase 3 Core Analytics Agents Specs: DORA & Delivery Harnesses', () => {
  describe('doraAgent & calculate_dora_metrics Tool Harness', () => {
    it('should compute exact DORA math rating and metrics in ANALYZE mode', async () => {
      const res = await doraMetricsTool.invoke({
        time_window: '30d',
        team_id: 'frontend_team',
        repo_id: 'em-taskflow-ai',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.name).toBe('calculate_dora_metrics');
      expect(res.data.rating).toBeDefined();
      if (res.data.rating === 'UNAVAILABLE') {
        expect(res.data.metrics).toBeNull();
        expect(res.data.data_availability).toBe('live_data_unavailable');
        expect(res.data.summary).toContain('DORA Metrics Unavailable');
      } else {
        expect(res.data.metrics.deployment_frequency).toContain('deploys/week');
        expect(typeof res.data.metrics.lead_time_hours).toBe('number');
        expect(typeof res.data.metrics.change_failure_rate_pct).toBe('number');
        expect(typeof res.data.metrics.mttr_hours).toBe('number');
        expect(res.data.bottlenecks).toBeDefined();
        expect(Array.isArray(res.data.bottlenecks)).toBe(true);
        expect(res.data.summary).toContain('DORA Performance Scorecard');
      }
    });

    it('should enforce anti-vanity principles by omitting individual contributor rankings in summary', async () => {
      const res = await doraMetricsTool.invoke({
        time_window: '30d',
        team_id: 'platform_team',
        repo_id: 'em-taskflow-ai',
      });

      expect(res.status).toBe('SUCCESS');
      // Anti-vanity verification: summary should not contain individual stack ranking
      expect(res.data.summary).not.toContain('Top Contributor:');
      expect(res.data.summary).not.toContain('Worst Developer:');
    });

    it('should create doraAgent with custom or default tools', () => {
      const agent = createDoraAgent();
      expect(agent).toBeDefined();
    });

    it('should not assign an implicit default team or repository', () => {
      const parsed = doraMetricsTool.schema.parse({});
      expect(parsed.team_id).toBeUndefined();
      expect(parsed.repo_id).toBeUndefined();
    });

    it('should support DRILL_DOWN mode to analyze specific DORA metrics in depth', async () => {
      const res = await doraMetricsTool.invoke({
        time_window: '30d',
        mode: 'DRILL_DOWN',
        metric: 'LEAD_TIME',
        repo_id: 'em-taskflow-ai',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.mode).toBe('DRILL_DOWN');
      expect(res.data.summary).toContain('Lead Time for Changes Drilldown');
    });
  });

  describe('deliveryAgent & analyze_delivery_bottlenecks Tool Harness', () => {
    describe('without a live answer (ADR-010: Redis copy, never a PostgreSQL snapshot)', () => {
      const CACHED_AT = '2026-01-05T09:00:00.000Z';
      let entries;

      beforeEach(() => {
        entries = new Map();
        setToolResultCacheClientForTests({
          get: async (key) => entries.get(key) ?? null,
          set: async (key, value) => { entries.set(key, value); return 'OK'; },
        });
      });

      afterEach(() => setToolResultCacheClientForTests(undefined));

      it('uses the cached live result and dates it by when it was cached', async () => {
        const live = { wip_count: 3, wip_limit: 5, blocked_tickets: [{ key: 'ENG-1', summary: 'Blocked', assignee: 'ana' }], missed_deadline_tickets: [], data_source: 'jira_live_mcp' };
        const args = { fetch_fresh_data: false, sprint_id: 'Sprint 9', sources: ['jira'] };
        const parsed = deliveryBottlenecksTool.schema.parse(args);
        entries.set(toolResultKey('analyze_delivery_bottlenecks', 'jira', parsed), JSON.stringify({ cachedAt: CACHED_AT, data: live }));
        const snapshotRead = spyOn(databaseService, 'getSprintAnalytics').and.resolveTo([{ wip_count: 9 }]);

        const res = await deliveryBottlenecksTool.invoke(args);
        expect(res.provenance[0]).toEqual(jasmine.objectContaining({ mode: 'snapshot', dataSource: 'redis_cache', asOf: CACHED_AT }));
        expect(res.data.summary).toContain('From the cached live result of 2026-01-05 09:00 UTC');
        expect(snapshotRead).not.toHaveBeenCalled();
      });

      it('never presents a cached DORA result as fresh live telemetry', async () => {
        const args = { fetch_fresh_data: false, team_id: 'platform_team', time_window: '30d' };
        const parsed = doraMetricsTool.schema.parse(args);
        const live = { deployment_frequency_per_week: 3.5, lead_time_hours: 19.4, change_failure_rate_pct: 4.2, mttr_hours: 1.6, synced_at: '2026-01-05T08:59:00.000Z', data_source: 'github_live_mcp' };
        entries.set(toolResultKey('calculate_dora_metrics', 'github', parsed), JSON.stringify({ cachedAt: CACHED_AT, data: live }));
        const res = await doraMetricsTool.invoke(args);
        expect(res.data.summary).toContain('Live source unavailable. From the cached live result of 2026-01-05 09:00 UTC');
        expect(res.data.summary).not.toContain('Fresh operational telemetry');
      });

      it('reports the data as unavailable when there is no cached result, without reading a snapshot', async () => {
        const snapshotRead = spyOn(databaseService, 'getSprintAnalytics').and.resolveTo([{ wip_count: 3 }]);
        const issuesRead = spyOn(databaseService, 'getGithubIssues').and.resolveTo([{ number: 1 }]);
        const res = await deliveryBottlenecksTool.invoke({ fetch_fresh_data: false, sprint_id: 'Sprint 9' });
        expect(res.data.delivery_risk_index).toBe('UNAVAILABLE');
        expect(res.data.summary).toContain('no cached result from the last 5 minutes');
        expect(snapshotRead).not.toHaveBeenCalled();
        expect(issuesRead).not.toHaveBeenCalled();
      });
    });

    it('should compute delivery risk and WIP metrics in ANALYZE mode with github, jira, and notion sources', async () => {
      const res = await deliveryBottlenecksTool.invoke({
        sources: ['github', 'jira', 'notion'],
        mode: 'ANALYZE',
        sprint_id: 'sprint_101',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.name).toBe('analyze_delivery_bottlenecks');
      expect(res.data.mode).toBe('ANALYZE');
      expect(res.data.delivery_risk_index).toBeDefined();
      if (res.data.delivery_risk_index === 'UNAVAILABLE') {
        expect(res.data.metrics).toBeNull();
        expect(res.data.data_availability).toBe('empty');
      } else {
        expect(res.data.metrics.wip_violations).toBeDefined();
        expect(typeof res.data.metrics.wip_violations).toBe('number');
        expect(res.data.summary).toContain('Delivery Bottleneck Scorecard');
      }
      expect(res.sourcesExecuted).toEqual(['github', 'jira', 'notion']);
    });

    it('should enforce anti-vanity principles in delivery summary by omitting developer shaming', async () => {
      const res = await deliveryBottlenecksTool.invoke({
        sources: ['github', 'jira'],
        mode: 'ANALYZE',
        sprint_id: 'sprint_101',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.summary).not.toContain('Slowest Developer:');
      expect(res.data.summary).not.toContain('Worst Performer:');
    });

    it('should return raw list of missed-deadline tickets in LIST_RAW mode', async () => {
      const res = await deliveryBottlenecksTool.invoke({
        sources: ['jira'],
        mode: 'LIST_RAW',
        filter: 'MISSED_DEADLINE',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.mode).toBe('LIST_RAW');
      expect(res.data.filter).toBe('MISSED_DEADLINE');
      expect(Array.isArray(res.data.items)).toBe(true);
    });

    it('should return raw list of stalled reviews in LIST_RAW mode', async () => {
      const res = await deliveryBottlenecksTool.invoke({
        sources: ['github'],
        mode: 'LIST_RAW',
        filter: 'STALLED_REVIEW',
      });

      expect(res.status).toBe('SUCCESS');
      expect(res.data.mode).toBe('LIST_RAW');
      expect(res.data.filter).toBe('STALLED_REVIEW');
      expect(Array.isArray(res.data.items)).toBe(true);
    });

    it('should create deliveryAgent with custom or default tools', () => {
      const agent = createDeliveryAgent();
      expect(agent).toBeDefined();
    });
  });
});
