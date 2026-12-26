import { z } from 'zod';
import { deliveryAgentPromptTemplate } from './prompts.js';
import { createDeterministicToolHarness, cachedResultLabel } from '../mcp/baseToolHarness.js';
import settingsService from '../services/settingsService.js';
import { getDirectOrFormattedGithubUrl, getDirectOrFormattedJiraUrl, formatMarkdownLinkOrCode } from '../utils/urlHelper.js';
import { info, warn, error } from '../utils/logger.js';
import { githubClient } from '../integrations/clients/GitHubClient.js';
import { jiraClient } from '../integrations/clients/JiraClient.js';
import { prBlockers, ticketSignal } from '../domain/auditSignals.js';
import { swallow } from '../core/safe.js';
import { createMicroAgent, safeExecuteMCPTool, resolveGithubTarget, resolveMemberTarget } from './baseAgent.js';

const hasFiniteMetric = (value) => typeof value === 'number' && Number.isFinite(value);

const asksForBlockers = (args) => ['BLOCKERS', 'BLOCKED_PRS'].includes(args?.target) || args?.filter === 'BLOCKERS';
/** Work-in-progress limit used when no source gives the team's own. */
const DEFAULT_WIP_LIMIT = 5;
const MAX_TICKETS = 100;
const MAX_ACTION_ITEMS = 5;

/** What stops a pull request from merging, as opposed to one that only waits its turn. */
const MERGE_BLOCKERS = new Set(['conflict', 'checks', 'changes_requested']);

/** Open pull requests that cannot merge, or null when GitHub did not return their states. */
async function readStuckPrs(prs, { owner, repo }) {
  const states = await githubClient.getOpenPrStates({ owner, repo }).catch(swallow('agent.delivery.openPrStates', null));
  if (!states || !prs) return null;
  return prs
    .map((pr) => ({ ...pr, blockers: prBlockers(states.get(pr.number)).filter((b) => MERGE_BLOCKERS.has(b.key)) }))
    .filter((pr) => pr.blockers.length > 0);
}

/** Tickets blocked by status, flag or a "blocked by" link: the same rules as the audit. */
async function readBlockedTickets(assignee) {
  if (!(await jiraClient.isReadable())) return null;
  const { issues, flaggedKeys, siteUrl, more } = await jiraClient.searchOpenIssues(assignee ? `assignee = "${assignee}"` : '');
  return {
    wip_count: null,
    wip_limit: null,
    jira_issues: [],
    blocked_tickets: issues.map((i) => ticketSignal(i, { flaggedKeys, siteUrl })).filter((t) => t?.kind === 'BLOCKED'),
    missed_deadline_tickets: [],
    checked_tickets: issues.length,
    more_tickets: more,
    source: 'jira_live_api',
    synced_at: new Date().toISOString(),
  };
}

const ownerOf = (name) => (name && name !== 'unassigned' ? name : 'Unassigned');

/**
 * One action per bottleneck the data shows, most urgent first. The owner is the ticket assignee or
 * the pull request author; a team-level action has none until the team agrees one.
 */
function draftActionItems({ blockedTickets, stuckPrs, stalledPrs, wipCount, wipLimit, missedDeadlines }) {
  const ticketRef = (t) => formatMarkdownLinkOrCode(`**${t.key}**`, getDirectOrFormattedJiraUrl(t));
  const prRef = (p) => formatMarkdownLinkOrCode(`**${p.id}**`, p.html_url);
  const stuckNumbers = new Set(stuckPrs.map((p) => p.number));
  const blockedKeys = new Set(blockedTickets.map((t) => t.key));
  return [
    ...blockedTickets.map((t) => ({
      task: `Agree how to unblock ${ticketRef(t)}: ${t.summary}`,
      owner: ownerOf(t.assignee),
      evidence: t.blocked_by ? `It waits on ${t.blocked_by}.` : `Its status is "${t.status || 'Blocked'}".`,
    })),
    ...stuckPrs.map((p) => ({
      task: `${p.blockers[0].action.replace(/\.$/, '')} on ${prRef(p)}: ${p.title}`,
      owner: ownerOf(p.assignee),
      evidence: `The pull request ${p.blockers.map((b) => b.text).join(' and ')}.`,
    })),
    ...stalledPrs.filter((p) => !stuckNumbers.has(p.number)).map((p) => ({
      task: `Get ${prRef(p)} reviewed and merged, or close it: ${p.title}`,
      owner: ownerOf(p.assignee),
      evidence: `It has been open for ${p.review_wait_hours}h.`,
    })),
    ...(wipCount !== null && wipCount > wipLimit ? [{
      task: `Finish or pause ${wipCount - wipLimit} in-progress ticket(s) before starting new work`,
      owner: 'Unassigned',
      evidence: `${wipCount} tickets are in progress against a limit of ${wipLimit}.`,
    }] : []),
    ...missedDeadlines.filter((t) => !blockedKeys.has(t.key)).map((t) => ({
      task: `Agree a new date or a smaller scope for ${ticketRef(t)}: ${t.summary}`,
      owner: ownerOf(t.assignee),
      evidence: `It was due ${t.due_date || 'on a date that is not recorded'}.`,
    })),
  ];
}

export const deliveryBottlenecksTool = createDeterministicToolHarness({
  name: 'analyze_delivery_bottlenecks',
  description: 'Analyzes team throughput, WIP limits, blocked tickets, PR review latency, or lists raw open issues/tickets across Jira, GitHub, and Notion.',
  featureFlagKey: 'delivery',
  schema: z.object({
    sources: z.array(z.enum(['github', 'jira', 'notion'])).default(['github', 'jira', 'notion']),
    mode: z.enum(['ANALYZE', 'LIST_RAW', 'CONCEPTUAL_ONLY']).default('ANALYZE'),
    filter: z.enum(['ALL', 'MISSED_DEADLINE', 'WIP_VIOLATION', 'STALLED_REVIEW', 'PRS', 'WIP_ITEMS', 'BLOCKERS']).default('ALL'),
    target: z.enum(['ALL', 'PRS', 'WIP_ITEMS', 'BLOCKERS', 'BLOCKED_PRS', 'ACTION_ITEMS']).default('ALL'),
    sprint_id: z.string().default('active_sprint'),
    board_id: z.string().default('main_board'),
    time_window: z.enum(['7d', '30d', '90d']).default('30d'),
    author: z.string().optional(),
    assignee: z.string().optional(),
    fetch_fresh_data: z.boolean().default(true),
  }),
  // Tier 1: Model Context Protocol (MCP) Multi-Source Executors
  mcpExecutors: {
    github: async (inputArgs) => {
      const { owner, repo } = resolveGithubTarget(inputArgs);
      const repoQuery = owner && repo ? `repo:${owner}/${repo}` : '';
      const itemsOf = (res) => {
        if (Array.isArray(res)) return res;
        if (res && Array.isArray(res.items)) return res.items;
        if (res && Array.isArray(res.data)) return res.data;
        return null;
      };

      let pullRequests = null;
      try {
        // Open pull requests; search is the fallback when the PR list call fails.
        let prsRes = await safeExecuteMCPTool('get_pull_requests', { owner, repo, state: 'open' });
        if (!itemsOf(prsRes)) {
          prsRes = await safeExecuteMCPTool('search_issues', { query: `${repoQuery} is:pr state:open`.trim() });
        }
        const items = itemsOf(prsRes);

        if (Array.isArray(items)) {
          const now = Date.now();
          const prs = items.map((i) => {
            const created = i.created_at ? new Date(i.created_at).getTime() : null;
            // Without a creation time the wait is unknown, not estimated.
            const waitHours = created === null || Number.isNaN(created) ? null : Number(Math.max(1, (now - created) / (1000 * 60 * 60)).toFixed(1));
            const prNum = i.number || i.id || 1;
            const prUrl = i.html_url && i.html_url.includes('/pull/')
              ? i.html_url
              : `https://github.com/${owner}/${repo}/pull/${prNum}`;

            return {
              id: `#${prNum}`,
              number: prNum,
              title: i.title,
              html_url: prUrl,
              state: i.state || 'open',
              repo: i.repo || `${owner}/${repo}`,
              assignee: i.user?.login || i.user || i.assignee || 'unassigned',
              review_wait_hours: waitHours,
              is_stalled: waitHours !== null && waitHours > 24.0,
            };
          });

          const measuredWaits = prs.map((p) => p.review_wait_hours).filter((h) => h !== null);
          pullRequests = {
            open_prs: prs.length,
            avg_pr_review_wait_hours: measuredWaits.length > 0 ? Number((measuredWaits.reduce((a, b) => a + b, 0) / measuredWaits.length).toFixed(1)) : null,
            stalled_prs_count: prs.filter((p) => p.is_stalled).length,
            blocked_prs: prs,
          };
        }
      } catch (err) {
        warn({ module: 'deliveryHarness', action: 'githubExecutor', err: err.message }, 'GitHub pull request fetch failed');
      }

      let openIssues = null;
      try {
        // Open issues are fetched on their own: PRs are not issues (E2E S9b).
        const issuesRes = await safeExecuteMCPTool('search_issues', { query: `${repoQuery} is:issue state:open`.trim() });
        const items = issuesRes?.status === 'UNAVAILABLE' ? null : itemsOf(issuesRes);
        if (Array.isArray(items)) {
          openIssues = {
            github_open_issues: items.map((i) => ({
              id: `#${i.number}`,
              number: i.number,
              title: i.title,
              html_url: i.html_url,
              state: i.state || 'open',
              repo: i.repo || `${owner}/${repo}`,
              author: i.user?.login || i.user || null,
              created_at: i.created_at || null,
            })),
            // GitHub's total match count; the list holds at most the first page.
            github_open_issues_count: Number.isFinite(issuesRes?.total_count) ? issuesRes.total_count : items.length,
          };
        }
      } catch (err) {
        warn({ module: 'deliveryHarness', action: 'githubIssuesExecutor', err: err.message }, 'GitHub open issue fetch failed');
      }

      if (!pullRequests && !openIssues) return null;
      return {
        ...(pullRequests || { open_prs: null, avg_pr_review_wait_hours: null, stalled_prs_count: null, blocked_prs: [] }),
        ...(openIssues || { github_open_issues: [], github_open_issues_count: null }),
        ...(asksForBlockers(inputArgs) || inputArgs.target === 'ACTION_ITEMS' ? { stuck_prs: await readStuckPrs(pullRequests?.blocked_prs, { owner, repo }) } : {}),
        source: 'mcp_github',
        synced_at: new Date().toISOString(),
      };
    },
    jira: async (inputArgs) => {
      try {
        if (asksForBlockers(inputArgs)) {
          const who = inputArgs.assignee || inputArgs.author;
          const { toolUsername } = who ? await resolveMemberTarget(who, 'jira') : {};
          if (who && !toolUsername) return null; // no Jira account on the roster: not everyone's tickets instead
          return await readBlockedTickets(toolUsername || null);
        }
        let jql = 'status in ("To Do", "In Progress", "Blocked", "Backlog")';
        // Work in progress is Jira's "In Progress" category; to-do and backlog tickets are not.
        let wipJql = 'statusCategory = "In Progress"';
        if (inputArgs?.assignee || inputArgs?.author) {
          const { toolUsername } = await resolveMemberTarget(inputArgs.assignee || inputArgs.author, 'jira');
          if (!toolUsername) return null; // no Jira account on the roster: not everyone's tickets instead
          jql += ` AND assignee = "${toolUsername}"`;
          wipJql += ` AND assignee = "${toolUsername}"`;
        }

        const [data, wip] = await Promise.all([jql, wipJql].map((q) => (
          safeExecuteMCPTool('jira_search', { jql: `${q} ORDER BY created DESC`, max_results: MAX_TICKETS }))));

        // An UNAVAILABLE answer is no data: returning null lets the harness use the cached live
        // result or mark Jira unavailable, instead of reporting zero tickets (E2E S8).
        const rawIssues = data && data.status !== 'UNAVAILABLE'
          ? (Array.isArray(data.issues) ? data.issues : (Array.isArray(data) ? data : null))
          : null;
        if (rawIssues) {
          const blocked = rawIssues.filter((i) => (i.status || '').toLowerCase().includes('block') || i.blocked_by);
          const wipIssues = wip && wip.status !== 'UNAVAILABLE' && Array.isArray(wip.issues) ? wip.issues : null;
          return {
            wip_count: wipIssues ? wip.total ?? wipIssues.length : null,
            wip_limit: null,
            wip_issues: wipIssues,
            open_tickets_count: data.total ?? rawIssues.length,
            jira_issues: rawIssues,
            // Only tickets that are blocked; never unblocked tickets standing in for blockers.
            blocked_tickets: blocked,
            missed_deadline_tickets: rawIssues.filter((i) => i.due_date && new Date(i.due_date) < new Date()),
            source: data.source || 'mcp_jira',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'deliveryHarness', action: 'jiraExecutor', err: err.message }, 'Jira executor notice');
      }
      return null;
    },
    notion: async () => {
      try {
        const res = await safeExecuteMCPTool('notion_search', { query: 'sprint goals working agreements' });

        if (res) {
          // The search result is not parsed into goals, so none are claimed.
          return {
            sprint_goals: null,
            working_agreements: null,
            source: 'mcp_notion',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'deliveryHarness', action: 'notionExecutor', err: err.message }, 'Notion executor notice');
      }
      return null;
    },
  },
  // Live data only (ADR-010). The harness first serves a cached live result (Redis, at most
  // 5 minutes old); past that each source reports no data, never a stored PostgreSQL snapshot.
  dbCacheFallback: async (source) => {
    if (source === 'jira' || source === 'notion') {
      return {
        wip_count: null,
        wip_limit: null,
        blocked_tickets: [],
        missed_deadline_tickets: [],
        sprint_goals: null,
        working_agreements: null,
        data_source: 'none',
        data_availability: 'live_data_unavailable',
      };
    }
    return {
      open_prs: null,
      avg_pr_review_wait_hours: null,
      stalled_prs_count: null,
      blocked_prs: [],
      github_open_issues: [],
      github_open_issues_count: null,
      data_source: 'none',
      data_availability: 'live_data_unavailable',
    };
  },
  // Deterministic Anti-Vanity Flow & Risk Engine
  computeMath: async (sourceResults, inputArgs) => {
    const allValues = Object.values(sourceResults);
    const gh = sourceResults.github?.data || sourceResults.default?.data || allValues[0]?.data || {};
    const jira = sourceResults.jira?.data || allValues[1]?.data || {};
    const notion = sourceResults.notion?.data || allValues[2]?.data || {};
    const mode = inputArgs.mode || 'ANALYZE';
    const filter = inputArgs.filter || 'ALL';

    const githubPrs = gh.blocked_prs || [];
    const githubOpenIssues = Array.isArray(gh.github_open_issues) ? gh.github_open_issues : [];
    const openIssuesCount = hasFiniteMetric(gh.github_open_issues_count) ? gh.github_open_issues_count : null;
    const jiraUnavailable = jira?.data_availability === 'live_data_unavailable';

    const target = inputArgs.target || 'ALL';
    const unavailable = (d) => d?.data_availability === 'live_data_unavailable';
    const unavailableList = (label, targetName) => ({
      mode: 'LIST_RAW',
      target: targetName,
      filter,
      totalItems: 0,
      items: [],
      data_availability: 'live_data_unavailable',
      summary: `### ⚠️ ${label} Unavailable\n\nThe live ${label === 'GitHub Pull Requests' ? 'GitHub' : 'Jira'} source did not answer and there is no cached result from the last 5 minutes, so this list is not shown. Check the integration in Admin → Settings, then ask again.`,
    });

    if (mode === 'LIST_RAW' || target === 'PRS' || target === 'WIP_ITEMS' || target === 'BLOCKERS' || target === 'BLOCKED_PRS' || filter === 'PRS' || filter === 'WIP_ITEMS' || filter === 'BLOCKERS') {
      if (target === 'PRS' || filter === 'PRS' || filter === 'STALLED_REVIEW') {
        if (unavailable(gh)) return unavailableList('GitHub Pull Requests', 'PRS');
        const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
        const defaultRepo = cachedGithub.owner && cachedGithub.repo ? `${cachedGithub.owner}/${cachedGithub.repo}` : (cachedGithub.repo || 'github_repo');
        const prList = (gh.blocked_prs || []).filter((p) => p.html_url && p.html_url.includes('/pull/'));
        const prRows = prList.map((p) => {
          const prNumber = p.id || ('#' + (p.number || ''));
          const prUrl = getDirectOrFormattedGithubUrl(p, defaultRepo);
          const prLink = formatMarkdownLinkOrCode(`**${prNumber}: ${p.title}**`, prUrl);
          const author = p.author || p.assignee || 'unassigned';
          const waitTime = hasFiniteMetric(p.review_wait_hours) ? `${p.review_wait_hours}h` : 'not measured';
          const status = p.is_stalled ? '🔴 Open >24h' : '🟢 Active';
          return `| ${prLink} | \`@${author}\` | ${waitTime} | ${status} | \`${p.repo || defaultRepo}\` |`;
        });

        const prSummary = prList.length > 0
          ? `### 🐙 GitHub Open Pull Requests (${prList.length} PRs)\n\n| Pull Request | Author | Open For | Status | Repository |\n| :--- | :--- | :---: | :---: | :--- |\n${prRows.join('\n')}\n\n> 💡 **Next step**: Start with pull requests open longer than 24h. Review turnaround itself is not measured.`
          : `### 🐙 GitHub Open Pull Requests (0 PRs)\n\n| Pull Request | Author | Open For | Status | Repository |\n| :--- | :--- | :---: | :---: | :--- |\n| *No open pull requests* | - | - | 🟢 All Merged | \`${defaultRepo}\` |`;

        return {
          mode: 'LIST_RAW',
          target: 'PRS',
          filter,
          totalItems: prList.length,
          items: prList,
          summary: prSummary,
        };
      }

      if (target === 'WIP_ITEMS' || filter === 'WIP_ITEMS' || filter === 'WIP_VIOLATION') {
        if (unavailable(jira)) return unavailableList('Jira Work Items', 'WIP_ITEMS');
        const wipTickets = jira.wip_issues;
        if (!Array.isArray(wipTickets)) return unavailableList('Jira Work Items', 'WIP_ITEMS');
        const wipTotal = hasFiniteMetric(jira.wip_count) ? jira.wip_count : wipTickets.length;
        const limit = hasFiniteMetric(jira.wip_limit) ? jira.wip_limit : DEFAULT_WIP_LIMIT;

        const wipRows = wipTickets.map((t) => {
          const url = getDirectOrFormattedJiraUrl(t);
          const link = formatMarkdownLinkOrCode(`**${t.key}**`, url);
          return `| ${link} | **${t.summary}** | \`@${t.assignee || 'unassigned'}\` | \`${t.status || 'status not recorded'}\` | ${hasFiniteMetric(t.days ?? t.days_blocked) ? `${t.days ?? t.days_blocked} days` : 'not recorded'} |`;
        });

        const wipSummary = wipTickets.length > 0
          ? `### 📋 Jira Tickets In Progress (${wipTotal} Items, Limit: ${limit})\n\n| Jira Key | Issue Summary | Assignee | Status | In-Progress Duration |\n| :--- | :--- | :--- | :---: | :---: |\n${wipRows.join('\n')}\n\n> 💡 **WIP Analysis**: **${wipTotal} tickets in progress** against ${hasFiniteMetric(jira.wip_limit) ? 'the' : 'a default'} limit of **${limit}** (${wipTotal > limit ? `${wipTotal - limit} over the limit` : 'within the limit'}).`
          : `### 📋 Jira Tickets In Progress (0 Items, Limit: ${limit})\n\n| Jira Key | Issue Summary | Assignee | Status | In-Progress Duration |\n| :--- | :--- | :--- | :---: | :---: |\n| *No tickets in progress* | - | - | - | - |`;

        return {
          mode: 'LIST_RAW',
          target: 'WIP_ITEMS',
          filter,
          totalItems: wipTotal,
          items: wipTickets,
          summary: wipSummary,
        };
      }

      if (target === 'BLOCKERS' || target === 'BLOCKED_PRS' || filter === 'BLOCKERS') {
        const stuckPrs = Array.isArray(gh.stuck_prs) ? gh.stuck_prs : null;
        if (target === 'BLOCKERS' && unavailable(jira) && !stuckPrs?.length) return unavailableList('Jira Blockers', 'BLOCKERS');
        const blockers = jira.blocked_tickets || [];
        const ticketLines = blockers.map((t) => {
          const reason = t.reasons?.length ? t.reasons.join(' ') : t.blocked_by ? `Blocked: it waits on ${t.blocked_by}.` : 'Blocked.';
          return `- ${formatMarkdownLinkOrCode(`**${t.key}**`, getDirectOrFormattedJiraUrl(t))}: ${t.summary}. ${reason} Owner: ${t.assignee || 'unassigned'}.`;
        });
        const checked = hasFiniteMetric(jira.checked_tickets)
          ? ` I checked ${jira.checked_tickets} open ticket(s)${jira.more_tickets ? ', and Jira has more that were not checked' : ''}.`
          : '';
        const ticketText = unavailable(jira)
          ? 'Jira did not answer, so blocked tickets were not checked.'
          : ticketLines.length > 0
            ? `${ticketLines.join('\n')}${jira.more_tickets ? `\n\n${checked.trim()}` : ''}`
            : `No ticket has a blocked status, a flag or an open "blocked by" link.${checked}`;
        const prLines = (stuckPrs || []).map((p) => `- ${formatMarkdownLinkOrCode(`**${p.id}**`, p.html_url)}: ${p.title} ${p.blockers.map((b) => b.text).join(' and ')}. ${p.blockers[0].action}`);
        const prText = stuckPrs === null
          ? 'GitHub did not return merge and review states, so pull requests were not checked.'
          : prLines.length > 0 ? prLines.join('\n') : 'No open pull request has conflicts, failing checks or requested changes.';

        if (target === 'BLOCKED_PRS') {
          return {
            mode: 'LIST_RAW',
            target,
            filter,
            totalItems: stuckPrs?.length || 0,
            items: stuckPrs || [],
            ...(stuckPrs === null ? { data_availability: 'live_data_unavailable' } : {}),
            summary: `### 🚫 Pull requests that cannot merge (${stuckPrs === null ? 'not checked' : stuckPrs.length})\n\n${prText}`,
          };
        }

        const blockerSummary = `### 🚫 What is blocked\n\n**Jira tickets (${unavailable(jira) ? 'not checked' : blockers.length})**\n\n${ticketText}\n\n**Pull requests that cannot merge (${stuckPrs === null ? 'not checked' : stuckPrs.length})**\n\n${prText}`;

        return {
          mode: 'LIST_RAW',
          target: 'BLOCKERS',
          filter,
          totalItems: blockers.length + (stuckPrs?.length || 0),
          items: [...blockers, ...(stuckPrs || [])],
          summary: blockerSummary,
        };
      }

      let rawList = [];
      if (filter === 'MISSED_DEADLINE') {
        rawList = jira.missed_deadline_tickets || [];
      } else {
        rawList = [...(jira.jira_issues || jira.blocked_tickets || []), ...(jira.missed_deadline_tickets || []), ...githubOpenIssues, ...githubPrs];
      }

      const rows = rawList.map((item) => {
        const key = item.key || item.id || item.number || 'ITEM';
        const url = item.html_url || getDirectOrFormattedJiraUrl(item) || getDirectOrFormattedGithubUrl(item);
        const keyLink = formatMarkdownLinkOrCode(`**${key}**`, url);
        const title = item.summary || item.title || 'Task';
        return `| ${keyLink} | ${title} | \`@${item.assignee || item.author || 'team'}\` | \`${item.status || item.state || 'open'}\` |`;
      });

      const genericSummary = `### 📋 Delivery Work Items (${rawList.length} Items)

| Item Key / ID | Title / Summary | Assignee | Status |
| :--- | :--- | :--- | :---: |
${rows.length > 0 ? rows.join('\n') : '| *No items found* | - | - | - |'}`;

      return {
        mode: 'LIST_RAW',
        filter,
        totalItems: rawList.length,
        items: rawList,
        summary: genericSummary,
      };
    }

    const allJiraIssues = jira.jira_issues || jira.blocked_tickets || [];
    const hasDeliveryData = githubPrs.length > 0 || hasFiniteMetric(gh.open_prs) || openIssuesCount !== null || allJiraIssues.length > 0 || hasFiniteMetric(jira.wip_count);

    if (!hasDeliveryData) {
      return {
        mode: 'ANALYZE',
        delivery_risk_index: 'UNAVAILABLE',
        metrics: null,
        blocked_prs: [],
        github_issues: [],
        blocked_tickets: [],
        missed_deadline_tickets: [],
        data_availability: 'empty',
        summary: '### ⚠️ Delivery Data Unavailable\n\nDelivery telemetry is unavailable from the live integrations (Jira, GitHub, Notion), and there is no cached result from the last 5 minutes.',
      };
    }

    const wipLimitIsDefault = !hasFiniteMetric(jira.wip_limit);
    const wipLimit = wipLimitIsDefault ? DEFAULT_WIP_LIMIT : jira.wip_limit;
    const wipCount = !jiraUnavailable && hasFiniteMetric(jira.wip_count) ? jira.wip_count : null;
    const wipViolations = wipCount === null ? 0 : Math.max(0, wipCount - wipLimit);
    const openTicketsCount = hasFiniteMetric(jira.open_tickets_count) ? jira.open_tickets_count : allJiraIssues.length;
    // Jira may not say whether more exist when the list is exactly full.
    const openTicketsText = allJiraIssues.length >= MAX_TICKETS && openTicketsCount === allJiraIssues.length ? `at least ${openTicketsCount}` : `${openTicketsCount}`;
    const avgPrWaitHours = hasFiniteMetric(gh.avg_pr_review_wait_hours) ? Number(gh.avg_pr_review_wait_hours.toFixed(1)) : null;
    const reviewMeasured = avgPrWaitHours !== null;
    const stalledPrsCount = gh.stalled_prs_count || 0;
    const blockedTickets = jira.blocked_tickets || [];
    const missedDeadlines = jira.missed_deadline_tickets || [];
    // Cycle time needs per-ticket start/finish times; none of the sources provide them.
    const cycleTimeP80Hours = hasFiniteMetric(jira.cycle_time_p80_hours) ? jira.cycle_time_p80_hours : null;

    // Risk index: the highest level any one factor reaches. The reasons name only the factors that
    // reach that level, so a figure that did not raise the risk is never given as its cause.
    const level = (value, medium, high) => (value === null || !medium(value) ? 'LOW' : high(value) ? 'HIGH' : 'MEDIUM');
    const riskFactors = [
      { level: level(wipViolations, (v) => v > 0, (v) => v >= 3), text: `${wipCount} tickets in progress, ${wipViolations} over the ${wipLimitIsDefault ? 'default ' : ''}limit of ${wipLimit}` },
      { level: level(avgPrWaitHours, (v) => v > 12, (v) => v > 24), text: `open pull requests are ${avgPrWaitHours}h old on average` },
      { level: level(blockedTickets.length, (v) => v >= 1, (v) => v >= 2), text: `${blockedTickets.length} blocked ticket(s)` },
    ];
    const riskIndex = ['HIGH', 'MEDIUM'].find((l) => riskFactors.some((f) => f.level === l)) || 'LOW';
    const riskReasons = riskIndex === 'LOW' ? [] : riskFactors.filter((f) => f.level === riskIndex).map((f) => f.text);

    if (target === 'ACTION_ITEMS') {
      const stuckPrs = Array.isArray(gh.stuck_prs) ? gh.stuck_prs : null;
      const all = draftActionItems({
        blockedTickets, stuckPrs: stuckPrs || [], stalledPrs: githubPrs.filter((p) => p.is_stalled), wipCount, wipLimit, missedDeadlines,
      });
      const items = all.slice(0, MAX_ACTION_ITEMS);
      const notChecked = [
        jiraUnavailable ? 'Jira tickets' : wipCount === null ? 'tickets in progress' : null,
        !hasFiniteMetric(gh.open_prs) ? 'pull requests' : stuckPrs === null ? 'pull request conflicts and checks' : null,
      ].filter(Boolean);
      const checked = [
        jiraUnavailable ? null : `${openTicketsText} open Jira ticket(s)${wipCount === null ? '' : `, ${wipCount} in progress (${wipLimitIsDefault ? 'default ' : ''}limit ${wipLimit})`}`,
        hasFiniteMetric(gh.open_prs) ? `${gh.open_prs} open pull request(s)` : null,
      ].filter(Boolean).join('; ');
      const list = items.map((a, i) => `${i + 1}. ${a.task}\n   - Owner: ${a.owner}\n   - Why: ${a.evidence}`).join('\n');
      const none = 'Nothing in the data I could read is blocked, stalled, overdue or over the work-in-progress limit, so there is no bottleneck to act on.';
      return {
        mode: 'ANALYZE',
        target,
        action_items: items,
        total_action_items: all.length,
        checked,
        not_checked: notChecked,
        summary: `### 🎯 De-bottlenecking Action Items (${items.length})\n\n${items.length > 0 ? list : none}`
          + (all.length > items.length ? `\n\n${all.length - items.length} more bottleneck(s) not listed.` : '')
          + (items.some((a) => a.owner === 'Unassigned') ? '\n\nAgree an owner with the team for each unassigned item.' : '')
          + `\n\nChecked: ${checked}.${notChecked.length > 0 ? ` Not checked, because the source did not answer: ${notChecked.join(', ')}.` : ''}`,
      };
    }

    const isCached = Boolean(gh.is_cached || jira.is_cached);
    const syncedAt = (isCached ? gh.cached_at || jira.cached_at : null) || gh.synced_at || jira.synced_at || null;
    // Cached data is the Redis copy of an earlier live result (at most 5 minutes old, ADR-010).
    const provenanceNotice = isCached
      ? `> ⚠️ **Notice**: Live delivery sources unavailable. ${cachedResultLabel(syncedAt)} (kept for at most 5 minutes).`
      : `> ✅ **Notice**: Fresh delivery telemetry retrieved via Live MCP integration (Jira/GitHub/Notion) at \`${syncedAt}\`.`;

    const formatWaitTime = (hours) => {
      if (typeof hours !== 'number' || !Number.isFinite(hours)) return 'not measured';
      if (hours >= 48) {
        return `${hours.toLocaleString()} hours (~${(hours / 24).toFixed(1)}d)`;
      }
      return `${hours} hours`;
    };

    const stalledPrsList = (gh.blocked_prs || []).filter((p) => p.is_stalled);
    const displayedStalledPrs = stalledPrsList.slice(0, 5);

    let prStallsFormatted = '';
    if (stalledPrsCount > 0 && displayedStalledPrs.length > 0) {
      prStallsFormatted = `- **PRs Open Longer Than 24h** (${stalledPrsCount}):\n` +
        displayedStalledPrs.map((p) => {
          const url = p.html_url || `https://github.com/${p.repo || 'github_repo'}/pull/${p.number}`;
          const waitStr = !hasFiniteMetric(p.review_wait_hours) ? 'an unmeasured time' : p.review_wait_hours >= 48 ? `${p.review_wait_hours}h (~${(p.review_wait_hours / 24).toFixed(1)}d)` : `${p.review_wait_hours}h`;
          return `  - [**${p.id || '#' + p.number}: ${p.title}**](${url}) — Open for **${waitStr}** | Author: \`@${p.assignee || 'unassigned'}\` | Repo: \`${p.repo || 'em-taskflow-ai'}\``;
        }).join('\n');
      if (stalledPrsCount > displayedStalledPrs.length) {
        prStallsFormatted += `\n  - *(and ${stalledPrsCount - displayedStalledPrs.length} more stalled PR(s))*`;
      }
    } else if (stalledPrsCount > 0) {
      prStallsFormatted = `- **PRs Open Longer Than 24h**: 🔴 ${stalledPrsCount} pull request(s).`;
    } else {
      prStallsFormatted = reviewMeasured
        ? `- **PRs Open Longer Than 24h**: 🟢 0.`
        : `- **PRs Open Longer Than 24h**: not measured (no open pull request with a creation time).`;
    }

    let jiraIssuesFormatted = '';
    if (allJiraIssues.length > 0) {
      jiraIssuesFormatted = `- **Open Jira Tickets** (${openTicketsText}, backlog included):\n` +
        allJiraIssues.slice(0, 10).map((t) => {
          const ticketUrl = getDirectOrFormattedJiraUrl(t) || t.html_url || t.url;
          const ticketRef = formatMarkdownLinkOrCode(`**${t.key}**`, ticketUrl);
          const metaParts = [];
          if (t.status) metaParts.push(`Status: \`${t.status}\``);
          if (t.assignee) metaParts.push(`Assignee: \`@${t.assignee}\``);
          if (t.priority) metaParts.push(`Priority: \`${t.priority}\``);
          const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
          return `  - ${ticketRef}: **${t.summary}**${metaStr}`;
        }).join('\n');
      if (allJiraIssues.length > 10) {
        jiraIssuesFormatted += `\n  - *(and ${Math.max(openTicketsCount, allJiraIssues.length) - 10} more Jira ticket(s))*`;
      }
    } else {
      jiraIssuesFormatted = jiraUnavailable
        ? `- **Open Jira Tickets**: ⚠️ Jira unavailable (no live answer and no cached result from the last 5 minutes), so tickets are not included.`
        : `- **Open Jira Tickets**: 🟢 0 open tickets found.`;
    }

    let openIssuesFormatted;
    if (openIssuesCount === null) {
      openIssuesFormatted = `- **Open GitHub Issues**: not available (the live GitHub issue search did not answer).`;
    } else if (githubOpenIssues.length === 0) {
      openIssuesFormatted = `- **Open GitHub Issues**: 🟢 0 open issues.`;
    } else {
      openIssuesFormatted = `- **Open GitHub Issues** (${openIssuesCount} open${openIssuesCount > githubOpenIssues.length ? `, first ${Math.min(githubOpenIssues.length, 10)} shown` : ''}):\n` +
        githubOpenIssues.slice(0, 10).map((i) => `  - ${formatMarkdownLinkOrCode(`**${i.id}: ${i.title}**`, i.html_url)}${i.author ? ` (opened by \`@${i.author}\`)` : ''}`).join('\n');
    }

    let blockersFormatted = '';
    if (blockedTickets.length > 0) {
      blockersFormatted = `- **Cross-Team Blockers**:\n` +
        blockedTickets.map((t) => {
          const ticketUrl = getDirectOrFormattedJiraUrl(t) || t.html_url || t.url;
          const ticketRef = formatMarkdownLinkOrCode(`**${t.key}**`, ticketUrl);
          const blockedByUrl = t.blocked_by ? getDirectOrFormattedJiraUrl(t.blocked_by) : null;
          const blockerRef = t.blocked_by ? formatMarkdownLinkOrCode(`**${t.blocked_by}**`, blockedByUrl) : '**Dependency**';
          const metaParts = [];
          if (t.status) metaParts.push(`Status: \`${t.status}\``);
          if (t.assignee) metaParts.push(`Assignee: \`@${t.assignee}\``);
          if (t.priority) metaParts.push(`Priority: \`${t.priority}\``);
          const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
          return `  - ${ticketRef}: **${t.summary}** — Blocked by ${blockerRef}${hasFiniteMetric(t.days_blocked) ? ` for **${t.days_blocked}d**` : ''}${metaStr}`;
        }).join('\n');
    } else {
      blockersFormatted = jiraUnavailable
        ? `- **Cross-Team Blockers**: not checked (Jira unavailable).`
        : `- **Cross-Team Blockers**: 🟢 No active blocked ticket dependencies.`;
    }

    let missedDeadlinesFormatted = '';
    if (missedDeadlines.length > 0) {
      missedDeadlinesFormatted = `- **Missed Milestone Deadlines**:\n` +
        missedDeadlines.map((t) => {
          const ticketUrl = getDirectOrFormattedJiraUrl(t) || t.html_url || t.url;
          const ticketRef = formatMarkdownLinkOrCode(`**${t.key}**`, ticketUrl);
          const metaParts = [];
          if (t.assignee) metaParts.push(`Assignee: \`@${t.assignee}\``);
          if (t.priority) metaParts.push(`Priority: \`${t.priority}\``);
          const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' | ')})` : '';
          return `  - ${ticketRef}: **${t.summary}** — Due: \`${t.due_date || 'date not recorded'}\`${hasFiniteMetric(t.days_overdue) ? ` (🔴 **Overdue by ${t.days_overdue}d**)` : ' (🔴 **Overdue**)'}${metaStr}`;
        }).join('\n');
    } else {
      missedDeadlinesFormatted = jiraUnavailable
        ? `- **Missed Milestone Deadlines**: not checked (Jira unavailable).`
        : `- **Missed Milestone Deadlines**: 🟢 All active tickets on track for sprint milestone.`;
    }

    const firstBlockedKey = blockedTickets[0]?.key;
    const firstBlockedBy = blockedTickets[0]?.blocked_by;
    const firstBlockedByRef = firstBlockedBy ? formatMarkdownLinkOrCode(`**${firstBlockedBy}**`, getDirectOrFormattedJiraUrl(firstBlockedBy)) : null;
    const firstBlockedKeyRef = firstBlockedKey ? formatMarkdownLinkOrCode(`**${firstBlockedKey}**`, getDirectOrFormattedJiraUrl(firstBlockedKey)) : null;
    const blockerRec = firstBlockedBy
      ? `Reallocate 1 engineer to resolve the upstream blocker on ${firstBlockedByRef} holding up ${firstBlockedKeyRef}.`
      : 'Reallocate 1 engineer to resolve critical upstream blockers.';

    const firstStalledPr = displayedStalledPrs[0];
    const stalledPrUrl = firstStalledPr ? getDirectOrFormattedGithubUrl(firstStalledPr) : null;
    const stalledPrRef = firstStalledPr ? formatMarkdownLinkOrCode(`**${firstStalledPr.id || '#' + (firstStalledPr.number || '')}**`, stalledPrUrl) : '';
    const stalledRec = displayedStalledPrs.length > 0
      ? `Swarm on stalled PRs (${stalledPrRef}) to clear the review queue within 2 hours.`
      : 'Swarm on stalled PRs to clear the review queue within 2 hours.';

    // Only recommend what the data shows a need for.
    const recs = [
      stalledPrsCount > 0 ? `**Pairing Session**: ${stalledRec}` : null,
      blockedTickets.length > 0 ? `**Unblock Critical Path**: ${blockerRec}` : null,
      wipViolations > 0 ? `**Stop Starting, Start Finishing**: Impose a temporary intake freeze until active WIP drops below ${wipLimit}.` : null,
      missedDeadlines.length > 0 ? `**Re-plan Missed Milestones**: Agree new dates or scope for the ${missedDeadlines.length} overdue ticket(s) with their owners.` : null,
    ].filter(Boolean);
    const recommendations = recs.length > 0
      ? recs.map((r, i) => `${i + 1}. ${r}`).join('\n')
      : '- No action needed: the available data shows no stalls, blockers or WIP overruns.';

    const summaryText = `### 🚨 Delivery Bottleneck Scorecard: Sprint '${inputArgs.sprint_id || 'active_sprint'}'

${provenanceNotice}

| Metric | Current Value | Healthy Benchmark | Risk Level |
| :--- | :--- | :--- | :--- |
| **Delivery Risk Index** | **${riskIndex}** | LOW | ${riskIndex === 'HIGH' ? '🔴 High Risk' : riskIndex === 'MEDIUM' ? '🟡 Moderate' : '🟢 Healthy'} |
| **Tickets In Progress (WIP)** | **${wipCount === null ? 'not available' : `${wipCount} tickets`}** | ≤ ${wipLimit} tickets${wipLimitIsDefault ? ' (default limit)' : ''} | ${wipCount === null ? '— Not measured' : wipViolations > 0 ? `🟡 ${wipViolations} over` : '🟢 Within limit'} |
| **Open Jira Tickets (with backlog)** | **${jiraUnavailable ? 'not available' : `${openTicketsText} tickets`}** | - | ${jiraUnavailable ? '— Jira unavailable' : openTicketsCount > 0 ? '📋 Open' : '🟢 Clear'} |
| **Open GitHub Issues** | **${openIssuesCount === null ? 'not available' : `${openIssuesCount} issues`}** | - | ${openIssuesCount === null ? '— GitHub issues unavailable' : openIssuesCount > 0 ? '📋 Open' : '🟢 None'} |
| **Open PR Age (Avg)** | **${formatWaitTime(avgPrWaitHours)}** | $\\le 12.0$ hours | ${!reviewMeasured ? '— Not measured' : avgPrWaitHours > 24.0 ? '🔴 Old' : avgPrWaitHours > 12.0 ? '🟡 Aging' : '🟢 Recent'} |
| **Cycle Time (P80)** | **${formatWaitTime(cycleTimeP80Hours)}** | $\\le 48.0$ hours | ${cycleTimeP80Hours === null ? '— Not measured' : cycleTimeP80Hours <= 48.0 ? '🟢 Rapid' : '🟡 Review Delays'} |
| **Blocked Dependency Count**| **${jiraUnavailable ? 'not available' : `${blockedTickets.length} tickets`}** | 0 tickets | ${jiraUnavailable ? '— Jira unavailable' : blockedTickets.length > 0 ? '🔴 Blocked' : '🟢 None'} |

> 💡 **Executive Bottom Line**: ${riskIndex === 'LOW' ? 'Delivery flow is **HEALTHY** on the available data.' : `Delivery flow is **${riskIndex === 'HIGH' ? 'HIGH' : 'MODERATE'} RISK**: ${riskReasons.join('; ')}.`}${jiraUnavailable ? ' Jira data was not available, so tickets, blockers and WIP are not included.' : ''}

<details open>
<summary><b>🔍 Active Work, Stalls & Jira Tickets (${openTicketsText} Jira Tickets, ${displayedStalledPrs.length} PRs)</b></summary>

${jiraIssuesFormatted}
${openIssuesFormatted}
${prStallsFormatted}
${blockersFormatted}
${missedDeadlinesFormatted}

</details>

<details>
<summary><b>📋 Team Working Agreement & SLA Compliance</b></summary>

- **Open PR Age**: ${reviewMeasured ? `open pull requests are **${formatWaitTime(avgPrWaitHours)}** old on average since they were created.` : 'not measured.'} Review turnaround is not measured.
- **WIP Constraint**: ${wipCount === null ? 'not measured (Jira did not return the tickets in progress).' : `**${wipCount} tickets in progress**, ${wipViolations} over the ${wipLimitIsDefault ? 'default ' : ''}limit of ${wipLimit}.`}

</details>

<details>
<summary><b>🎯 Strategic De-Bottlenecking Recommendations</b></summary>

${recommendations}

</details>
`;

    return {
      mode: 'ANALYZE',
      sprint_id: inputArgs.sprint_id || 'active_sprint',
      delivery_risk_index: riskIndex,
      risk_reasons: riskReasons,
      metrics: {
        wip_violations: wipViolations,
        wip_count: wipCount,
        wip_limit: wipLimit,
        wip_limit_is_default: wipLimitIsDefault,
        open_jira_tickets_count: jiraUnavailable ? null : openTicketsCount,
        avg_open_pr_age_hours: avgPrWaitHours,
        cycle_time_p80_hours: cycleTimeP80Hours,
        stalled_prs_count: stalledPrsCount,
        blocked_tickets_count: jiraUnavailable ? null : blockedTickets.length,
        missed_deadlines_count: jiraUnavailable ? null : missedDeadlines.length,
        open_github_issues_count: openIssuesCount,
        open_prs_count: hasFiniteMetric(gh.open_prs) ? gh.open_prs : null,
      },
      open_prs: githubPrs.map(({ review_wait_hours, ...pr }) => ({ ...pr, open_for_hours: review_wait_hours })),
      github_issues: githubOpenIssues,
      high_priority_tickets: allJiraIssues.filter((t) => /^(highest|high|critical|blocker)$/i.test(t.priority || '')),
      blocked_tickets: blockedTickets,
      missed_deadline_tickets: missedDeadlines,
      sprint_goals: notion.sprint_goals || null,
      is_cached: isCached,
      synced_at: syncedAt,
      summary: summaryText,
    };
  },
});

export function createDeliveryAgent(customTools = null, options = {}) {
  return createMicroAgent({
    name: options.name || 'delivery_agent',
    defaultTool: deliveryBottlenecksTool,
    promptTemplate: deliveryAgentPromptTemplate,
    customTools,
    options,
  });
}
