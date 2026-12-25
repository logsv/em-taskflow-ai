/**
 * GitHubClient (GoF Adapter / Facade Pattern)
 * Encapsulates all GitHub REST API communication, authentication header normalization,
 * and structured logging.
 */

import { BaseIntegrationClient } from './BaseIntegrationClient.js';
import settingsService from '../../services/settingsService.js';
import { swallow } from '../../core/safe.js';
import { getGithubOAuthAccess } from '../../mcp/githubOAuthProvider.js';

const DORA_MAX_PAGES = 20;

const OPEN_PR_STATES = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number isDraft mergeable reviewDecision baseRefName
        reviewRequests { totalCount }
        latestReviews(first: 20) { nodes { state } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

export class GitHubClient extends BaseIntegrationClient {
  constructor() {
    super('github', 5000);
  }

  /**
   * Resolves authentication headers and repository configuration.
   * @param {Record<string, any>} overrides
   */
  getCredentials(overrides = {}) {
    const raw = settingsService.getCachedSettings() || settingsService.cachedRawSettings || {};
    const gh = raw?.mcp?.github || {};

    const token = (overrides.token !== undefined ? overrides.token : (gh.token || process.env.GITHUB_TOKEN || '')).trim();
    const owner = (overrides.owner !== undefined ? overrides.owner : (gh.owner || process.env.GITHUB_OWNER || '')).trim();
    const repo = (overrides.repo !== undefined ? overrides.repo : (gh.repo || process.env.GITHUB_REPO || '')).trim();

    let authHeader = '';
    if (token) {
      const cleanToken = token.replace(/^Bearer\s+Bearer\s+/i, 'Bearer ').replace(/^token\s+token\s+/i, 'token ');
      authHeader = cleanToken.startsWith('Bearer ') || cleanToken.startsWith('token ') ? cleanToken : `token ${cleanToken}`;
    }

    return { token, owner, repo, authHeader };
  }

  /**
   * Credentials for data calls: a connected GitHub OAuth token takes precedence over the PAT,
   * unless the caller passes an explicit token.
   * @param {Record<string, any>} overrides
   */
  async resolveCredentials(overrides = {}) {
    const creds = this.getCredentials(overrides);
    if (overrides.token !== undefined) return creds;
    const access = await getGithubOAuthAccess().catch(swallow('integrations.clients.GitHubClient.oauthToken', null));
    if (access?.status === 'connected') {
      return { ...creds, token: access.accessToken, authHeader: `Bearer ${access.accessToken}`, authMode: 'oauth' };
    }
    // OAuth was connected but can no longer be used: keep the PAT and flag the reconnect.
    return access?.status === 'expired' ? { ...creds, oauthWarning: 'reconnect_required' } : creds;
  }

  /**
   * Tests connection to GitHub API.
   * @param {Record<string, any>} credentials
   */
  async testConnection(credentials = {}) {
    const { token, owner, repo, authHeader } = this.getCredentials(credentials);

    if (!token) {
      return this.formatTestResult(false, 'No GitHub Personal Access Token configured');
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    try {
      return await this.execute('testConnection', async () => {
        // 1. Verify user profile
        const userRes = await http.get('https://api.github.com/user');
        const login = userRes.data?.login;

        // 2. If repo configured, verify repository access
        let repoAccess = null;
        if (owner && repo) {
          try {
            const repoRes = await http.get(`https://api.github.com/repos/${owner}/${repo}`);
            repoAccess = {
              fullName: repoRes.data?.full_name,
              private: repoRes.data?.private,
              defaultBranch: repoRes.data?.default_branch,
            };
          } catch (_rErr) {
            repoAccess = { accessible: false };
          }
        }

        return this.formatTestResult(true, `Successfully connected to GitHub as @${login}`, {
          user: login,
          scopes: userRes.headers['x-oauth-scopes'] || 'token',
          rateLimitRemaining: userRes.headers['x-ratelimit-remaining'],
          repoAccess,
        });
      }, { user: token.slice(0, 7) });
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      return this.formatTestResult(false, `GitHub connection failed: ${msg}`, { error: msg });
    }
  }

  /**
   * Searches GitHub issues and pull requests.
   * @param {string} query
   * @param {Record<string, any>} options
   */
  async searchIssues(query, options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    if (!authHeader) return { total_count: 0, items: [] };

    let q = query || 'is:open';
    if (owner && repo && !q.includes('repo:')) {
      q = `repo:${owner}/${repo} ${q}`;
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('searchIssues', async () => {
      const res = await http.get('https://api.github.com/search/issues', {
        params: { q, per_page: options.perPage || 15 },
      });
      return res.data;
    }, { query: q });
  }

  /**
   * Fetches open pull requests for a repository.
   * @param {Record<string, any>} options
   */
  async getPullRequests(options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    const targetOwner = options.owner || owner;
    const targetRepo = options.repo || repo;

    if (!authHeader || !targetOwner || !targetRepo) return [];

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('getPullRequests', async () => {
      const res = await http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/pulls`, {
        params: {
          state: options.state || 'open',
          per_page: options.perPage || 20,
          sort: 'created',
          direction: 'desc',
        },
      });
      return Array.isArray(res.data) ? res.data : [];
    }, { owner: targetOwner, repo: targetRepo });
  }

  /**
   * Fetches issue or pull request details by number.
   * @param {number} issueNumber
   * @param {Record<string, any>} options
   */
  async getIssue(issueNumber, options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    const targetOwner = options.owner || owner;
    const targetRepo = options.repo || repo;

    if (!authHeader || !targetOwner || !targetRepo || !issueNumber) return null;

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('getIssue', async () => {
      const res = await http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/issues/${issueNumber}`);
      return res.data;
    }, { issueNumber, owner: targetOwner, repo: targetRepo });
  }

  /**
   * Fetches every pull request merged to the default branch in the time window, plus releases,
   * for DORA calculations. Throws when the pull requests cannot be read, so that a failed call is
   * never reported as zero deployments.
   * @param {Record<string, any>} options
   */
  async getDoraEvents(options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    const targetOwner = options.owner || owner;
    const targetRepo = options.repo || repo;

    if (!authHeader || !targetOwner || !targetRepo) throw new Error('GitHub is not configured');

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });
    const days = { '7d': 7, '90d': 90 }[options.time_window] || 30;
    const since = Date.now() - days * 86400000;

    const readMergedPrs = async () => {
      const merged = [];
      for (let page = 1; page <= DORA_MAX_PAGES; page += 1) {
        const res = await http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/pulls`, {
          params: { state: 'closed', sort: 'updated', direction: 'desc', per_page: 100, page },
        });
        const batch = Array.isArray(res.data) ? res.data : [];
        // Merges into other branches (stacked pull requests) are not deployments.
        merged.push(...batch.filter((p) => p.merged_at && new Date(p.merged_at).getTime() >= since
          && (!p.base?.repo?.default_branch || p.base.ref === p.base.repo.default_branch)));
        // Sorted by last update, and a merge is an update: nothing older can be in the window.
        const last = batch[batch.length - 1];
        if (batch.length < 100 || new Date(last.updated_at).getTime() < since) return merged;
      }
      throw new Error(`More than ${DORA_MAX_PAGES * 100} pull requests in the time window`);
    };

    return this.execute('getDoraEvents', async () => {
      const [mergedPrs, releasesRes] = await Promise.all([
        readMergedPrs(),
        http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/releases`, {
          params: { per_page: 15 },
        }).catch(swallow('integrations.github', { data: [] })),
      ]);
      return {
        releases: releasesRes.data || [],
        pull_requests: mergedPrs,
        total_merged_prs: mergedPrs.length,
      };
    }, { owner: targetOwner, repo: targetRepo });
  }

  /**
   * Merge, check and review state of the open pull requests, in one GraphQL call.
   * @param {Record<string, any>} options
   * @returns {Promise<Map<number, any>>} GraphQL nodes by pull request number
   */
  async getOpenPrStates(options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    if (!authHeader || !owner || !repo) throw new Error('GitHub is not configured');
    const http = this.createAxiosInstance({ Authorization: authHeader });
    return this.execute('getOpenPrStates', async () => {
      const res = await http.post('https://api.github.com/graphql', { query: OPEN_PR_STATES, variables: { owner, repo } });
      const nodes = res.data?.data?.repository?.pullRequests?.nodes;
      if (!Array.isArray(nodes)) throw new Error(res.data?.errors?.[0]?.message || 'Unexpected GitHub GraphQL response');
      return new Map(nodes.filter(Boolean).map((n) => [n.number, n]));
    }, { owner, repo });
  }

  /**
   * Fetches the profile of the authenticated user (token owner), or null without credentials.
   * @param {Record<string, any>} options
   */
  async getAuthenticatedUser(options = {}) {
    const { authHeader } = await this.resolveCredentials(options);
    if (!authHeader) return null;

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('getAuthenticatedUser', async () => {
      const res = await http.get('https://api.github.com/user');
      return res.data || null;
    });
  }

  /**
   * Fetches repository contributors for team roster discovery.
   * @param {Record<string, any>} options
   */
  async getContributors(options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    const targetOwner = options.owner || owner;
    const targetRepo = options.repo || repo;

    if (!authHeader || !targetOwner || !targetRepo) return [];

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('getContributors', async () => {
      const res = await http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/contributors`, {
        params: { per_page: 30 },
      });
      return Array.isArray(res.data) ? res.data : [];
    }, { owner: targetOwner, repo: targetRepo });
  }

  /**
   * Fetches recent commits for author discovery.
   * @param {Record<string, any>} options
   */
  async getCommits(options = {}) {
    const { authHeader, owner, repo } = await this.resolveCredentials(options);
    const targetOwner = options.owner || owner;
    const targetRepo = options.repo || repo;

    if (!authHeader || !targetOwner || !targetRepo) return [];

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/vnd.github.v3+json',
    });

    return this.execute('getCommits', async () => {
      const res = await http.get(`https://api.github.com/repos/${targetOwner}/${targetRepo}/commits`, {
        params: { per_page: 30 },
      });
      return Array.isArray(res.data) ? res.data : [];
    }, { owner: targetOwner, repo: targetRepo });
  }
}

export const githubClient = new GitHubClient();
export default githubClient;
