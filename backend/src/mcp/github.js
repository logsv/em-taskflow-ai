/**
 * GitHub MCP Tool Harness (GoF Adapter / Facade Pattern)
 * Declarative DynamicStructuredTools wrapping the unified GitHubClient.
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import githubClient from "../integrations/clients/GitHubClient.js";
import { info, warn, debug } from "../utils/logger.js";
import { measureMergedPrs } from "../utils/doraMetrics.js";
import { ticketKeys } from "../utils/ticketKeys.js";
import { openPullRequest } from "../domain/auditSignals.js";
import { recordHandledError } from "../core/safe.js";

/** Most results GitHub gives in one page of a search. */
const MAX_SEARCH_PAGE = 100;
const MAX_RETURNED = 15;
const MAX_RETURNED_FULL = 50;

/**
 * How the open pull requests among these are doing, by the audit's rules: how many are stalled and what
 * they wait for. Null when GitHub does not say.
 */
async function openPrProgress(items) {
  const open = items.filter((item) => item.pull_request && item.state === "open");
  if (open.length === 0) return new Map();
  try {
    const states = await githubClient.getOpenPrStates();
    return new Map(open.map((item) => {
      const { isStalled, blockers } = openPullRequest(item, states.get(item.number));
      return [item.number, { stalled: isStalled, waits_for: blockers.map((b) => b.text) }];
    }));
  } catch (err) {
    recordHandledError("mcp.github.openPrProgress", err);
    return null;
  }
}

export function createNativeGithubTools() {
  const searchIssuesTool = new DynamicStructuredTool({
    name: "search_issues",
    description: "Search GitHub issues and pull requests. Searches the repository configured in Admin → Settings unless the query names another with repo:owner/name. Example query for open issues: is:issue is:open",
    schema: z.object({
      query: z.string().describe("GitHub search query string, e.g. is:issue is:open (the configured repository is added automatically)"),
      full: z.boolean().optional().describe("Read up to 100 matches, return 50 of them and the numbers of all"),
      only: z.array(z.string()).optional().describe("With full: count and return only the items with these numbers"),
      mentions: z.array(z.string()).optional().describe("With full: count and return only the items that name one of these Jira tickets in the title or description"),
    }),
    func: async ({ query, full, only, mentions }) => {
      try {
        debug({ module: "githubMCP", action: "search_issues", query }, `Executing search_issues: query="${query}"`);
        const res = await githubClient.searchIssues(query, full ? { perPage: MAX_SEARCH_PAGE } : {});
        const found = res?.items || [];
        const keysOf = (item) => ticketKeys(item.title, item.body || "");
        const items = found.filter((item) => (!only || only.includes(String(item.number))) && (!mentions || keysOf(item).some((key) => mentions.includes(key))));
        const total = Number.isFinite(res?.total_count) ? res.total_count : found.length;
        const progress = mentions ? await openPrProgress(items) : null;
        const notes = [
          ...((only || mentions) && total > found.length ? ["GitHub has more matches than could be checked, so some may be missing here."] : []),
          ...(mentions && !progress ? ["GitHub did not say what the open pull requests wait for."] : []),
        ];
        const formatted = items.slice(0, full ? MAX_RETURNED_FULL : MAX_RETURNED).map((item) => ({
          title: item.title,
          number: item.number,
          state: item.state,
          html_url: item.html_url,
          user: item.user?.login,
          repo: item.repository_url?.split("/").slice(-2).join("/"),
          created_at: item.created_at,
          body: item.body ? item.body.substring(0, 200) : "",
          ...progress?.get(item.number),
        }));
        // total_count is GitHub's full match count; items holds a part of them.
        return JSON.stringify({
          total_count: only || mentions ? items.length : total,
          // Only when every match was read: a part of the numbers would pass for all.
          ...(full && total <= found.length ? { record_ids: items.map((item) => String(item.number)), ticket_keys: [...new Set(items.flatMap(keysOf))] } : {}),
          ...(notes.length ? { note: notes.join(" ") } : {}),
          ...(progress?.size ? { open_pull_requests: [...progress.values()] } : {}),
          items: formatted,
          source: "github_live_api",
        }, null, 2);
      } catch (err) {
        warn({ module: "githubMCP", action: "search_issues_error", err: err.message }, "GitHub search_issues failed or unconfigured");
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "github",
          reason: "GITHUB_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `GitHub search failed: ${err.message}. Check the GitHub integration in Admin Settings.`,
        }, null, 2);
      }
    },
  });

  const issueReadTool = new DynamicStructuredTool({
    name: "issue_read",
    description: "Read details of a specific GitHub issue by issue_number. Owner and repo default to the repository configured in Admin → Settings: leave them empty unless the user names another repository.",
    schema: z.object({
      owner: z.string().optional().describe("GitHub repository owner/username"),
      repo: z.string().optional().describe("GitHub repository name"),
      issue_number: z.number().describe("Issue number"),
    }),
    func: async ({ owner, repo, issue_number }) => {
      try {
        debug({ module: "githubMCP", action: "issue_read", owner, repo, issue_number }, `Executing issue_read: #${issue_number}`);
        const item = await githubClient.getIssue(issue_number, { owner, repo });
        if (!item) {
          return JSON.stringify({ error: `Issue #${issue_number} not found` }, null, 2);
        }
        return JSON.stringify({
          title: item.title,
          number: item.number,
          state: item.state,
          html_url: item.html_url,
          user: item.user?.login,
          body: item.body,
          created_at: item.created_at,
          comments: item.comments,
        }, null, 2);
      } catch (err) {
        warn({ module: "githubMCP", action: "issue_read_error", issue_number, err: err.message }, `GitHub issue_read failed for #${issue_number}`);
        return JSON.stringify({ error: err.message }, null, 2);
      }
    },
  });

  const getDoraEventsTool = new DynamicStructuredTool({
    name: "get_dora_events",
    description: "Fetch pull request lifecycles, release tags, and deployment events from GitHub for DORA metrics analysis. Owner and repo default to the repository configured in Admin → Settings: leave them empty unless the user names another repository.",
    schema: z.object({
      owner: z.string().optional().describe("GitHub repository owner/organization"),
      repo: z.string().optional().describe("GitHub repository name"),
      time_window: z.enum(["7d", "30d", "90d"]).default("30d").describe("Time window for DORA analysis"),
    }),
    func: async ({ owner, repo, time_window = "30d" }) => {
      try {
        debug({ module: "githubMCP", action: "get_dora_events", owner, repo, time_window }, `Executing get_dora_events: ${owner}/${repo} (${time_window})`);
        const doraRes = await githubClient.getDoraEvents({ owner, repo, time_window });
        const { releases = [], pull_requests = [] } = doraRes;

        const days = time_window === "7d" ? 7 : time_window === "90d" ? 90 : 30;
        const sinceDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
        const recentReleases = releases.filter((rel) => new Date(rel.published_at || rel.created_at) >= sinceDate);
        // A merge to the default branch is a deployment. Review wait, MTTR and CI build time need
        // review, incident and Actions timestamps this tool does not read, so they stay null.
        const measured = measureMergedPrs(pull_requests, days);

        const { owner: defaultOwner, repo: defaultRepo } = githubClient.getCredentials({ owner, repo });

        return JSON.stringify({
          repo_id: owner && repo ? `${owner}/${repo}` : (defaultOwner && defaultRepo ? `${defaultOwner}/${defaultRepo}` : "configured_repo"),
          time_window,
          deployment_frequency_per_week: measured.deploymentFrequencyPerWeek,
          lead_time_hours: measured.leadTimeHours,
          change_failure_rate_pct: measured.changeFailureRatePct,
          mttr_hours: null,
          review_wait_time_hours: null,
          ci_build_time_hours: null,
          pull_requests_analyzed: measured.merged.length,
          releases_analyzed: recentReleases.length,
          is_cached: false,
          synced_at: new Date().toISOString(),
          data_source: "github_live_mcp",
          pr_summaries: measured.merged.slice(0, 10),
        }, null, 2);
      } catch (err) {
        warn({ module: "githubMCP", action: "get_dora_events_error", err: err.message }, "GitHub get_dora_events failed");
        return JSON.stringify({ error: err.message, data_source: "failed" });
      }
    },
  });

  const getPullRequestsTool = new DynamicStructuredTool({
    name: "get_pull_requests",
    description: "Fetch pull requests from GitHub for code review queues and delivery tracking. Owner and repo default to the repository configured in Admin → Settings: leave them empty unless the user names another repository.",
    schema: z.object({
      owner: z.string().optional().describe("GitHub repository owner/username"),
      repo: z.string().optional().describe("GitHub repository name"),
      state: z.enum(["open", "closed", "all"]).default("open").describe("State of pull requests"),
    }),
    func: async ({ owner, repo, state = "open" }) => {
      try {
        debug({ module: "githubMCP", action: "get_pull_requests", owner, repo, state }, `Executing get_pull_requests: state=${state}`);
        const pulls = await githubClient.getPullRequests({ owner, repo, state });
        const { owner: defaultOwner, repo: defaultRepo } = githubClient.getCredentials({ owner, repo });
        const effectiveRepo = owner && repo ? `${owner}/${repo}` : (defaultOwner && defaultRepo ? `${defaultOwner}/${defaultRepo}` : "github_repo");

        const formatted = pulls.map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          html_url: item.html_url || `https://github.com/${effectiveRepo}/pull/${item.number}`,
          user: item.user?.login || "unassigned",
          repo: effectiveRepo,
          created_at: item.created_at,
          updated_at: item.updated_at,
          draft: Boolean(item.draft),
        }));

        return JSON.stringify(formatted, null, 2);
      } catch (err) {
        warn({ module: "githubMCP", action: "get_pull_requests_error", err: err.message }, "GitHub get_pull_requests failed");
        return JSON.stringify([], null, 2);
      }
    },
  });

  return [searchIssuesTool, issueReadTool, getDoraEventsTool, getPullRequestsTool];
}

let cachedTools = null;

export async function getGithubTools() {
  if (!cachedTools) {
    cachedTools = createNativeGithubTools();
    info({ module: "githubMCP", action: "getGithubTools", toolCount: cachedTools.length }, `Initialized ${cachedTools.length} Native GitHub REST tools`);
  }
  return cachedTools;
}

export async function closeGithubMcp() {
  cachedTools = null;
}

export default getGithubTools;
