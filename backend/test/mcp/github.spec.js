import githubClient from '../../src/integrations/clients/GitHubClient.js';
import { createNativeGithubTools } from '../../src/mcp/github.js';

const tool = (name) => createNativeGithubTools().find((t) => t.name === name);

describe('GitHub MCP tools: measured figures only (E2E 2026-12-08)', () => {
  beforeEach(() => spyOn(githubClient, 'getCredentials').and.returnValue({ owner: 'o', repo: 'r' }));

  it('get_dora_events returns null for MTTR, CI build time and review wait, which it does not measure', async () => {
    const mergedAt = new Date(Date.now() - 2 * 86400000).toISOString();
    const createdAt = new Date(Date.now() - 3 * 86400000).toISOString();
    spyOn(githubClient, 'getDoraEvents').and.resolveTo({ releases: [], pull_requests: [{ number: 1, title: 'hotfix login', created_at: createdAt, merged_at: mergedAt }] });
    const out = JSON.parse(await tool('get_dora_events').func({ time_window: '30d' }));
    expect(out.mttr_hours).toBeNull();
    expect(out.ci_build_time_hours).toBeNull();
    expect(out.review_wait_time_hours).toBeNull();
    expect(out.lead_time_hours).toBe(24);
    expect(out.change_failure_rate_pct).toBe(100);
  });

  it('get_dora_events reports lead time and change failure rate as null when nothing was merged', async () => {
    spyOn(githubClient, 'getDoraEvents').and.resolveTo({ releases: [], pull_requests: [] });
    const out = JSON.parse(await tool('get_dora_events').func({ time_window: '30d' }));
    expect(out.deployment_frequency_per_week).toBe(0);
    expect(out.lead_time_hours).toBeNull();
    expect(out.change_failure_rate_pct).toBeNull();
  });

  it('search_issues returns GitHub\'s total count with the first page of items', async () => {
    spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 33, items: [{ number: 12, title: 'Login fails', state: 'open' }] });
    const out = JSON.parse(await tool('search_issues').func({ query: 'is:issue state:open' }));
    expect(out.total_count).toBe(33);
    expect(out.items.map((i) => i.number)).toEqual([12]);
  });

  it('search_issues reports UNAVAILABLE on failure instead of an empty list', async () => {
    spyOn(githubClient, 'searchIssues').and.rejectWith(new Error('401 Bad credentials'));
    const out = JSON.parse(await tool('search_issues').func({ query: 'is:issue state:open' }));
    expect(out.status).toBe('UNAVAILABLE');
    expect(out.items).toBeUndefined();
    expect(out.total_count).toBeUndefined();
  });

  it('tells the model owner and repo default to the configured repository, so it does not ask for them', () => {
    expect(tool('search_issues').description).toContain('repository configured in Admin');
    for (const name of ['issue_read', 'get_pull_requests', 'get_dora_events']) {
      expect(tool(name).description).toContain('default to the repository configured in Admin');
    }
  });
});

describe('GitHubClient.getDoraEvents', () => {
  const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const pr = (number, days, ref = 'main') => ({ number, title: 'Dispatch jobs', created_at: ago(days + 1), updated_at: ago(days), merged_at: ago(days), base: { ref, repo: { default_branch: 'main' } } });
  let pages;
  let requested;

  beforeEach(() => {
    requested = [];
    spyOn(githubClient, 'getCredentials').and.returnValue({ owner: 'o', repo: 'r' });
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 'Bearer x', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'createAxiosInstance').and.returnValue({
      get: async (url, { params }) => {
        if (/releases$/.test(url)) return { data: [] };
        requested.push(params.page);
        if (!pages) throw new Error('502');
        return { data: pages[params.page - 1] || [] };
      },
    });
  });

  it('reads every page of the window, stops after it, and leaves out merges into other branches', async () => {
    pages = [
      Array.from({ length: 100 }, (_, i) => pr(i + 1, 1)),
      [pr(101, 2), pr(102, 2, 'feat/stacked'), ...Array.from({ length: 98 }, (_, i) => pr(200 + i, 40))],
      [pr(999, 1)],
    ];
    const res = await githubClient.getDoraEvents({ time_window: '30d' });
    expect(res.total_merged_prs).toBe(101);
    expect(requested).toEqual([1, 2]);
  });

  it('reports a failed read as failed, not as zero deployments', async () => {
    pages = null;
    const out = JSON.parse(await tool('get_dora_events').func({ time_window: '30d' }));
    expect(out.data_source).toBe('failed');
    expect(out.deployment_frequency_per_week).toBeUndefined();
  });

  it('does not take "dispatch" for a patch', async () => {
    pages = [[pr(1, 1)]];
    const out = JSON.parse(await tool('get_dora_events').func({ time_window: '30d' }));
    expect(out.change_failure_rate_pct).toBe(0);
  });
});
