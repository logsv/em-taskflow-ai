import { info } from '../utils/logger.js';

/**
 * GitHub issue sync into PostgreSQL is turned off (ADR-010): GitHub data is read live by the
 * tools through GitHubClient, and the last live result is kept in Redis for at most 5 minutes.
 * Nothing is written to `github_issues`. The endpoints stay so the UI gets a clear answer.
 */
export const GITHUB_SYNC_DISABLED_MESSAGE = 'GitHub sync is turned off: GitHub data is read live and is not stored in the database.';

class GithubSyncService {
  async syncGithubData(repoName) {
    info({ module: 'githubSyncService', action: 'syncGithubData', repo: repoName || null }, 'GitHub sync requested but turned off (live reads only)');
    return {
      success: false,
      disabled: true,
      count: 0,
      dbSavedCount: 0,
      repo: repoName || null,
      error: GITHUB_SYNC_DISABLED_MESSAGE,
    };
  }

  async getSyncStatus() {
    return {
      mode: 'live',
      postgresql: {
        count: 0,
        lastSyncedAt: null,
        disabled: true,
      },
    };
  }
}

const githubSyncService = new GithubSyncService();
export default githubSyncService;
