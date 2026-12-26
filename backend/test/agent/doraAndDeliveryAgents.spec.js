import { doraMetricsTool, createDoraAgent } from '../../src/agent/doraAgent.js';
import { deliveryBottlenecksTool, createDeliveryAgent } from '../../src/agent/deliveryAgent.js';
import databaseService from '../../src/db/postgres.js';
import { setToolResultCacheClientForTests, toolResultKey } from '../../src/cache/toolResultCache.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';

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
        // A figure is a measured number or null ("not measured"); never an invented default.
        const measuredOrNull = (v) => v === null || (typeof v === 'number' && Number.isFinite(v));
        expect(measuredOrNull(res.data.metrics.lead_time_hours)).toBeTrue();
        expect(measuredOrNull(res.data.metrics.change_failure_rate_pct)).toBeTrue();
        expect(measuredOrNull(res.data.metrics.mttr_hours)).toBeTrue();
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

    it('reports DORA as unavailable, not zero deployments, when GitHub is not configured', async () => {
      spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: '', owner: '', repo: '' });
      const res = await doraMetricsTool.invoke({ time_window: '7d', repo_id: 'acme/not-configured' });
      expect(res.data.rating).toBe('UNAVAILABLE');
      expect(res.data.metrics).toBeNull();
    });

    it('should support DRILL_DOWN mode to analyze specific DORA metrics in depth', async () => {
      const at = (days) => new Date(Date.now() - days * 86400000).toISOString();
      spyOn(githubClient, 'getDoraEvents').and.resolveTo({ releases: [], pull_requests: [{ number: 1, title: 'Feature', created_at: at(3), merged_at: at(2) }] });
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

  // E2E 2026-12-08: unavailable sources and unmeasured figures must never read as zero.
  describe('missing data is reported as missing', () => {
    beforeEach(() => setToolResultCacheClientForTests({ get: async () => null, set: async () => 'OK' }));
    afterEach(() => setToolResultCacheClientForTests(undefined));

    it('shows DORA figures that were not measured as "not measured" and never rates them Elite', async () => {
      const original = doraMetricsTool.mcpExecutors.github;
      doraMetricsTool.mcpExecutors.github = async () => ({
        deployment_frequency_per_week: 8, lead_time_hours: 4, change_failure_rate_pct: 0, mttr_hours: null,
        review_wait_time_hours: null, ci_build_time_hours: null, data_source: 'github_live_mcp', synced_at: '2026-12-08T10:00:00.000Z',
      });
      try {
        const res = await doraMetricsTool.invoke({ time_window: '30d', sources: ['github'] });
        expect(res.data.metrics.mttr_hours).toBeNull();
        expect(res.data.metrics.change_failure_rate_pct).toBe(0);
        expect(res.data.rating).toBe('HIGH');
        expect(res.data.summary).toContain('| **Time to Restore (MTTR)**| **not measured**');
        expect(res.data.summary).toContain('Not measured: MTTR');
        expect(res.data.summary).not.toContain('all four metrics are within healthy ranges');
      } finally {
        doraMetricsTool.mcpExecutors.github = original;
      }
    });

    it('treats an UNAVAILABLE Jira answer as no data, not as zero tickets', async () => {
      spyOn(jiraClient, 'searchJql').and.rejectWith(new Error('Jira not configured'));
      expect(await deliveryBottlenecksTool.mcpExecutors.jira({})).toBeNull();
    });

    it('lists only blocked tickets as blockers', async () => {
      spyOn(jiraClient, 'searchJql').and.resolveTo({ total: 2, issues: [
        { key: 'ENG-1', fields: { summary: 'Open work', status: { name: 'In Progress' } } },
        { key: 'ENG-2', fields: { summary: 'Waiting', status: { name: 'Blocked' } } },
      ] });
      const data = await deliveryBottlenecksTool.mcpExecutors.jira({});
      expect(data.jira_issues.length).toBe(2);
      expect(data.blocked_tickets.map((t) => t.key)).toEqual(['ENG-2']);
    });

    describe('what is blocked', () => {
      const issue = (key, fields = {}) => ({ key, fields: { summary: `Work ${key}`, created: new Date().toISOString(), status: { name: 'To Do', statusCategory: { key: 'new' } }, ...fields } });
      const ask = () => deliveryBottlenecksTool.invoke({ sources: ['github', 'jira'], target: 'BLOCKERS' });
      let search;

      beforeEach(() => {
        spyOn(jiraClient, 'isReadable').and.resolveTo(true);
        search = spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => (jql.includes('Flagged')
          ? { issues: [issue('ENG-3')] }
          : { total: 4, issues: [issue('ENG-1'), issue('ENG-2', { status: { name: 'Blocked', statusCategory: { key: 'indeterminate' } } }), issue('ENG-3'),
            issue('ENG-4', { issuelinks: [{ type: { inward: 'is blocked by' }, inwardIssue: { key: 'OPS-9', fields: { status: { statusCategory: { key: 'new' } } } } }] })] }));
        spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 0, items: [] });
        spyOn(githubClient, 'getPullRequests').and.resolveTo([7, 8].map((number) => ({ number, title: `Change ${number}`, state: 'open', html_url: `https://github.com/o/r/pull/${number}`, created_at: '2026-12-08T00:00:00Z', user: { login: 'ana' } })));
        spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map([
          [7, { mergeable: 'CONFLICTING', baseRefName: 'main', reviewRequests: { totalCount: 0 } }],
          [8, { mergeable: 'MERGEABLE', reviewRequests: { totalCount: 1 } }],
        ]));
      });

      it('finds tickets blocked by status, flag or link, and pull requests that cannot merge', async () => {
        const { data } = await ask();
        expect(data.items.filter((i) => i.key).map((t) => t.key).sort()).toEqual(['ENG-2', 'ENG-3', 'ENG-4']);
        expect(data.summary).toContain('it waits on OPS-9');
        expect(data.summary).toContain('has merge conflicts. Resolve the conflicts with main.');
        expect(data.summary).not.toContain('Change 8');
        expect(data.summary).not.toContain('ENG-1');
      });

      it('answers a question about blocked pull requests with only those, and why', async () => {
        const { data } = await deliveryBottlenecksTool.invoke({ sources: ['github', 'jira'], target: 'BLOCKED_PRS' });
        expect(data.items.map((p) => p.number)).toEqual([7]);
        expect(data.summary).toContain('cannot merge (1)');
        expect(data.summary).toContain('has merge conflicts. Resolve the conflicts with main.');
        expect(data.summary).not.toContain('Jira');
      });

      it('says what it checked when nothing is blocked', async () => {
        search.and.callFake(async (jql) => (jql.includes('Flagged') ? { issues: [] } : { total: 250, issues: [issue('ENG-1')] }));
        githubClient.getOpenPrStates.and.resolveTo(new Map());
        const { data } = await ask();
        expect(data.totalItems).toBe(0);
        expect(data.summary).toContain('I checked 1 open ticket(s), and Jira has more that were not checked.');
        expect(data.summary).toContain('No open pull request has conflicts');
      });

      it('never reports an unread source as clear', async () => {
        search.and.rejectWith(new Error('Jira is down'));
        const partial = (await ask()).data.summary;
        expect(partial).toMatch(/Jira did not answer|cached/i);
        expect(partial).toContain('has merge conflicts');
        githubClient.getOpenPrStates.and.rejectWith(new Error('403'));
        const none = (await ask()).data.summary;
        expect(none).not.toContain('No open pull request has conflicts');
      });
    });

    it('fetches open GitHub issues separately from pull requests', async () => {
      spyOn(githubClient, 'getPullRequests').and.resolveTo([{ number: 7, title: 'Add cache', state: 'open', html_url: 'https://github.com/o/r/pull/7', created_at: '2026-12-08T00:00:00Z', user: { login: 'ana' } }]);
      const search = spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 33, items: [{ number: 12, title: 'Login fails', state: 'open', html_url: 'https://github.com/o/r/issues/12', user: { login: 'ben' } }] });
      const data = await deliveryBottlenecksTool.mcpExecutors.github({});
      expect(search.calls.mostRecent().args[0]).toContain('is:issue state:open');
      expect(data.open_prs).toBe(1);
      expect(data.blocked_prs[0].number).toBe(7);
      expect(data.github_open_issues.map((i) => i.number)).toEqual([12]);
      expect(data.github_open_issues_count).toBe(33);
    });

    it('says Jira is unavailable and shows real open issues when only GitHub answers', async () => {
      const original = { ...deliveryBottlenecksTool.mcpExecutors };
      deliveryBottlenecksTool.mcpExecutors.github = async () => ({
        open_prs: 0, avg_pr_review_wait_hours: null, stalled_prs_count: 0, blocked_prs: [],
        github_open_issues: [{ id: '#12', number: 12, title: 'Login fails', html_url: 'https://github.com/o/r/issues/12', author: 'ben' }],
        github_open_issues_count: 33, source: 'mcp_github', synced_at: '2026-12-08T10:00:00.000Z',
      });
      deliveryBottlenecksTool.mcpExecutors.jira = async () => null;
      try {
        const res = await deliveryBottlenecksTool.invoke({ sources: ['github', 'jira'], mode: 'ANALYZE' });
        expect(res.data.metrics.open_github_issues_count).toBe(33);
        expect(res.data.metrics.blocked_tickets_count).toBeNull();
        expect(res.data.metrics.wip_count).toBeNull();
        expect(res.data.github_issues.map((i) => i.number)).toEqual([12]);
        expect(res.data.summary).toContain('Jira unavailable');
        expect(res.data.summary).toContain('Login fails');
        expect(res.data.summary).not.toContain('0 active Jira issues');
        expect(res.data.summary).not.toContain('No active blocked ticket dependencies');
      } finally {
        Object.assign(deliveryBottlenecksTool.mcpExecutors, original);
      }
    });

    it('rates each DORA metric on its own benchmark', async () => {
      const original = doraMetricsTool.mcpExecutors.github;
      doraMetricsTool.mcpExecutors.github = async () => ({
        deployment_frequency_per_week: 12.13, lead_time_hours: 200, change_failure_rate_pct: 0, mttr_hours: null,
        data_source: 'github_live_mcp', synced_at: '2026-12-08T10:00:00.000Z',
      });
      try {
        const { data } = await doraMetricsTool.invoke({ sources: ['github'] });
        expect(data.rating).toBe('MEDIUM');
        expect(data.tier_per_metric).toEqual({ deployment_frequency: 'ELITE', lead_time: 'MEDIUM', change_failure_rate: 'ELITE', mttr: null });
        expect(data.summary).toContain('**12.13 deploys/week** | ELITE Tier');
        expect(data.summary).toContain('**not measured** | Not measured');
      } finally {
        doraMetricsTool.mcpExecutors.github = original;
      }
    });
  });

  describe('work in progress, risk and action items', () => {
    const ticket = (n, status, fields = {}) => ({ key: `ENG-${n}`, fields: { summary: `Work ${n}`, status: { name: status }, ...fields } });
    const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
    const pull = (number, hours) => ({ number, title: `Change ${number}`, state: 'open', html_url: `https://github.com/o/r/pull/${number}`, created_at: hoursAgo(hours), user: { login: 'ana' } });
    const backlog = Array.from({ length: 20 }, (_, i) => ticket(i + 1, 'To Do'));
    let open;
    let inProgress;
    let pulls;
    let states;

    beforeEach(() => {
      setToolResultCacheClientForTests({ get: async () => null, set: async () => 'OK' });
      open = { total: 45, issues: backlog };
      inProgress = { total: 2, issues: [ticket(1, 'In Progress'), ticket(2, 'In Progress')] };
      pulls = [pull(7, 11.4)];
      states = new Map();
      spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => {
        const answer = jql.includes('statusCategory = "In Progress"') ? inProgress : open;
        if (answer instanceof Error) throw answer;
        return answer;
      });
      spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 0, items: [] });
      spyOn(githubClient, 'getPullRequests').and.callFake(async () => pulls);
      spyOn(githubClient, 'getOpenPrStates').and.callFake(async () => states);
    });
    afterEach(() => setToolResultCacheClientForTests(undefined));

    const run = async (args = {}) => (await deliveryBottlenecksTool.invoke({ sources: ['github', 'jira'], ...args })).data;

    it('does not count to-do and backlog tickets as work in progress', async () => {
      const data = await run();
      expect(data.metrics.wip_count).toBe(2);
      expect(data.metrics.wip_violations).toBe(0);
      expect(data.metrics.open_jira_tickets_count).toBe(45);
      expect(data.delivery_risk_index).toBe('LOW');
      expect(data.risk_reasons).toEqual([]);
    });

    it('gives only the factors that raised the risk as its reasons', async () => {
      inProgress = { total: 9, issues: [ticket(1, 'In Progress')] };
      const data = await run();
      expect(data.delivery_risk_index).toBe('HIGH');
      expect(data.risk_reasons).toEqual(['9 tickets in progress, 4 over the default limit of 5']);
      expect(data.metrics.avg_open_pr_age_hours).toBeCloseTo(11.4, 1);
      expect(data.summary).not.toContain('Review Latency');
    });

    it('reports work in progress as not measured when only that search fails', async () => {
      inProgress = new Error('Jira timeout');
      const data = await run();
      expect(data.metrics.wip_count).toBeNull();
      expect(data.summary).toContain('| **Tickets In Progress (WIP)** | **not available**');
    });

    it('lists only tickets in progress when asked for WIP', async () => {
      const data = await run({ target: 'WIP_ITEMS' });
      expect(data.items.map((t) => t.key)).toEqual(['ENG-1', 'ENG-2']);
    });

    it('drafts one owned action per bottleneck, and leaves unknown owners unassigned', async () => {
      open = { total: 2, issues: [ticket(4, 'Blocked', { assignee: { displayName: 'Ben' } }), ticket(5, 'To Do', { duedate: '2020-01-01' })] };
      inProgress = { total: 7, issues: [] };
      pulls = [pull(7, 30), pull(8, 30), pull(9, 2)];
      states = new Map([[7, { mergeable: 'CONFLICTING', baseRefName: 'main' }]]);
      const data = await run({ target: 'ACTION_ITEMS' });
      expect(data.action_items.map((a) => a.owner)).toEqual(['Ben', 'ana', 'ana', 'Unassigned', 'Unassigned']);
      expect(data.action_items[1].task).toContain('Resolve the conflicts with main on');
      expect(data.action_items[3].evidence).toBe('7 tickets are in progress against a limit of 5.');
      expect(data.summary).not.toContain('Change 9');
    });

    it('says there is no bottleneck instead of inventing an action', async () => {
      const data = await run({ target: 'ACTION_ITEMS' });
      expect(data.action_items).toEqual([]);
      expect(data.summary).toContain('there is no bottleneck to act on');
      expect(data.summary).toContain('45 open Jira ticket(s), 2 in progress (default limit 5); 1 open pull request(s)');
    });

    it('names the sources it could not check', async () => {
      open = new Error('Jira is down');
      const data = await run({ target: 'ACTION_ITEMS' });
      expect(data.summary).toContain('Not checked, because the source did not answer: Jira tickets.');
    });
  });
});
