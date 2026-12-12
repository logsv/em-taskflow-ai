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
