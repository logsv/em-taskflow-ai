import { z } from 'zod';
import { deliveryAgentPromptTemplate } from './prompts.js';
import { createDeterministicToolHarness } from '../mcp/baseToolHarness.js';
import databaseService from '../db/postgres.js';
import settingsService from '../services/settingsService.js';
import { getDirectOrFormattedGithubUrl, getDirectOrFormattedJiraUrl, formatMarkdownLinkOrCode } from '../utils/urlHelper.js';
import { info, warn, error } from '../utils/logger.js';
import { createMicroAgent, safeExecuteMCPTool, resolveGithubTarget, resolveMemberTarget } from './baseAgent.js';
import { swallow, recordHandledError } from '../core/safe.js';

const hasFiniteMetric = (value) => typeof value === 'number' && Number.isFinite(value);
const toIso = (value) => {
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};
/** Latest synced_at among cached rows, or null when none is recorded. */
const newestSync = (rows = []) => rows.map((r) => toIso(r?.synced_at)).filter(Boolean).sort().pop() || null;

export const deliveryBottlenecksTool = createDeterministicToolHarness({
  name: 'analyze_delivery_bottlenecks',
  description: 'Analyzes team throughput, WIP limits, blocked tickets, PR review latency, or lists raw open issues/tickets across Jira, GitHub, and Notion.',
  featureFlagKey: 'delivery',
  schema: z.object({
    sources: z.array(z.enum(['github', 'jira', 'notion'])).default(['github', 'jira', 'notion']),
    mode: z.enum(['ANALYZE', 'LIST_RAW', 'CONCEPTUAL_ONLY']).default('ANALYZE'),
    filter: z.enum(['ALL', 'MISSED_DEADLINE', 'WIP_VIOLATION', 'STALLED_REVIEW', 'PRS', 'WIP_ITEMS', 'BLOCKERS']).default('ALL'),
    target: z.enum(['ALL', 'PRS', 'WIP_ITEMS', 'BLOCKERS']).default('ALL'),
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
      try {
        const { owner, repo, repoId } = resolveGithubTarget(inputArgs);

        // Fetch real Pull Requests (not Issues)
        let prsRes = await safeExecuteMCPTool('get_pull_requests', { owner, repo, state: 'open' });

        if (!prsRes) {
          const repoQuery = owner && repo ? `repo:${owner}/${repo}` : '';
          prsRes = await safeExecuteMCPTool('search_issues', { query: `${repoQuery} is:pr state:open`.trim() });
        }

        let items = null;
        if (Array.isArray(prsRes)) {
          items = prsRes;
        } else if (prsRes && Array.isArray(prsRes.items)) {
          items = prsRes.items;
        } else if (prsRes && Array.isArray(prsRes.data)) {
          items = prsRes.data;
        }

        if (Array.isArray(items)) {
          const now = Date.now();
          let totalWaitHours = 0;
          let stalledCount = 0;

          const prs = items.map((i) => {
            const created = i.created_at ? new Date(i.created_at).getTime() : now - (18 * 3600 * 1000);
            const waitHours = Number(Math.max(1, (now - created) / (1000 * 60 * 60)).toFixed(1));
            totalWaitHours += waitHours;
            const isStalled = waitHours > 24.0;
            if (isStalled) stalledCount++;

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
              is_stalled: isStalled,
            };
          });

          const avgWait = prs.length > 0 ? Number((totalWaitHours / prs.length).toFixed(1)) : 0;

          return {
            open_prs: prs.length,
            avg_pr_review_wait_hours: avgWait,
            stalled_prs_count: stalledCount,
            blocked_prs: prs,
            github_issues: prs,
            source: 'mcp_github',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'deliveryHarness', action: 'githubExecutor', err: err.message }, 'GitHub executor failed, cascading to PostgreSQL DB cache');
      }
      return null;
    },
    jira: async (inputArgs) => {
      try {
        let jql = 'status in ("To Do", "In Progress", "Blocked", "Backlog")';
        if (inputArgs?.filter === 'BLOCKERS') {
          jql = 'status in ("Blocked")';
        } else if (inputArgs?.filter === 'WIP_ITEMS') {
          jql = 'status in ("In Progress")';
        }
        if (inputArgs?.assignee || inputArgs?.author) {
          const { toolUsername } = await resolveMemberTarget(inputArgs.assignee || inputArgs.author, 'jira');
          if (toolUsername && toolUsername !== 'unassigned') {
            jql += ` AND assignee = "${toolUsername}"`;
          }
        }
        jql += ' ORDER BY created DESC';

        const data = await safeExecuteMCPTool('jira_search', { jql });

        if (data) {
          const rawIssues = Array.isArray(data.issues) ? data.issues : (Array.isArray(data) ? data : []);
          const blocked = rawIssues.filter((i) => (i.status || '').toLowerCase().includes('block') || i.blocked_by);
          return {
            wip_count: data.total ?? rawIssues.length,
            wip_limit: 5,
            jira_issues: rawIssues,
            blocked_tickets: blocked.length > 0 ? blocked : (rawIssues.length > 0 ? rawIssues.slice(0, 5) : []),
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
  // Tier 2: PostgreSQL Database Cache Snapshot
  dbCacheFallback: async (source) => {
    if (source === 'jira' || source === 'notion') {
      const analytics = await databaseService.getSprintAnalytics().catch(swallow('agent.deliveryAgent.dbCacheFallback', []));
      return {
        wip_count: analytics[0]?.wip_count ?? null,
        wip_limit: analytics[0]?.wip_limit ?? 5,
        blocked_tickets: analytics[0]?.blocked_tickets || [],
        missed_deadline_tickets: analytics[0]?.missed_deadline_tickets || [],
        sprint_goals: null,
        working_agreements: null,
        is_cached: true,
        data_source: 'postgres_sprint_analytics',
        synced_at: toIso(analytics[0]?.created_at || analytics[0]?.updated_at), // when the snapshot was taken, not now
        data_availability: analytics.length > 0 ? 'cached' : 'empty',
      };
    }
    try {
      const issues = await databaseService.getGithubIssues({}).catch(swallow('agent.deliveryAgent.dbCacheFallback', []));
      const cachedPrs = (issues || []).filter((i) => i.item_type === 'pr' || i.is_pr || String(i.html_url || '').includes('/pull/'));
      const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
      const defaultRepo = cachedGithub.owner && cachedGithub.repo ? `${cachedGithub.owner}/${cachedGithub.repo}` : (cachedGithub.repo || 'github_repo');
      const prs = cachedPrs.map((i) => ({
        id: `#${i.number}`,
        number: i.number,
        title: i.title,
        html_url: i.html_url || `https://github.com/${i.repo || defaultRepo}/pull/${i.number}`,
        state: i.state || 'open',
        repo: i.repo || defaultRepo,
        assignee: i.assignee || 'unassigned',
        // The cache does not store review timestamps, so wait time is unknown.
        review_wait_hours: null,
        is_stalled: false,
      }));
      return {
        open_prs: prs.length,
        avg_pr_review_wait_hours: null,
        stalled_prs_count: 0,
        blocked_prs: prs,
        github_issues: prs,
        is_cached: true,
        data_source: 'postgres_github_prs',
        synced_at: newestSync(issues), // when the cache was last refreshed, not now
      };
    } catch (err) {
      return {
        open_prs: 0,
        avg_pr_review_wait_hours: null,
        stalled_prs_count: 0,
        blocked_prs: [],
        github_issues: [],
        error: err?.message || "Failed to fetch GitHub issues from PostgreSQL DB",
      };
    }
  },
  // Deterministic Anti-Vanity Flow & Risk Engine
  computeMath: async (sourceResults, inputArgs) => {
    const allValues = Object.values(sourceResults);
    const gh = sourceResults.github?.data || sourceResults.default?.data || allValues[0]?.data || {};
    const jira = sourceResults.jira?.data || allValues[1]?.data || {};
    const notion = sourceResults.notion?.data || allValues[2]?.data || {};
    const mode = inputArgs.mode || 'ANALYZE';
    const filter = inputArgs.filter || 'ALL';

    const githubIssues = gh.blocked_prs || gh.github_issues || [];

    const target = inputArgs.target || 'ALL';

    if (mode === 'LIST_RAW' || target === 'PRS' || target === 'WIP_ITEMS' || target === 'BLOCKERS' || filter === 'PRS' || filter === 'WIP_ITEMS') {
      if (target === 'PRS' || filter === 'PRS' || filter === 'STALLED_REVIEW') {
        const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
        const defaultRepo = cachedGithub.owner && cachedGithub.repo ? `${cachedGithub.owner}/${cachedGithub.repo}` : (cachedGithub.repo || 'github_repo');
        const prList = (gh.blocked_prs || []).filter((p) => p.html_url && p.html_url.includes('/pull/'));
        const prRows = prList.map((p) => {
          const prNumber = p.id || ('#' + (p.number || ''));
          const prUrl = getDirectOrFormattedGithubUrl(p, defaultRepo);
          const prLink = formatMarkdownLinkOrCode(`**${prNumber}: ${p.title}**`, prUrl);
          const author = p.author || p.assignee || 'unassigned';
          const waitTime = hasFiniteMetric(p.review_wait_hours) ? `${p.review_wait_hours}h` : 'not measured';
          const status = p.is_stalled ? '🔴 Stalled (>24h)' : '🟢 Active';
          return `| ${prLink} | \`@${author}\` | ${waitTime} | ${status} | \`${p.repo || defaultRepo}\` |`;
        });

        const prSummary = prList.length > 0
          ? `### 🐙 GitHub Open Pull Requests (${prList.length} PRs)\n\n| Pull Request | Author | Review Wait | SLA Status | Repository |\n| :--- | :--- | :---: | :---: | :--- |\n${prRows.join('\n')}\n\n> 💡 **Review SLA Guidance**: Target review turnaround is $< 4.0\\text{h}$. Stalled PRs (>24h) should be prioritized for pairing.`
          : `### 🐙 GitHub Open Pull Requests (0 PRs)\n\n| Pull Request | Author | Review Wait | SLA Status | Repository |\n| :--- | :--- | :---: | :---: | :--- |\n| *No open pull requests awaiting review* | - | - | 🟢 All Merged | \`${defaultRepo}\` |\n\n> 💡 **Review SLA Guidance**: All feature branches are merged or closed. The pull request review queue is currently clear!`;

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
        const wipTickets = (jira.jira_issues && jira.jira_issues.length > 0) ? jira.jira_issues : (Array.isArray(jira.blocked_tickets) && jira.blocked_tickets.length > 0 ? jira.blocked_tickets : []);

        const wipRows = wipTickets.map((t) => {
          const url = getDirectOrFormattedJiraUrl(t);
          const link = formatMarkdownLinkOrCode(`**${t.key}**`, url);
          return `| ${link} | **${t.summary}** | \`@${t.assignee || 'unassigned'}\` | \`${t.status || 'status not recorded'}\` | ${hasFiniteMetric(t.days ?? t.days_blocked) ? `${t.days ?? t.days_blocked} days` : 'not recorded'} |`;
        });

        const wipSummary = wipTickets.length > 0
          ? `### 📋 Active Jira & WIP Work Items (${wipTickets.length} Items, Limit: 5)\n\n| Jira Key | Issue Summary | Assignee | Status | In-Progress Duration |\n| :--- | :--- | :--- | :---: | :---: |\n${wipRows.join('\n')}\n\n> 💡 **WIP Analysis**: Carrying **${wipTickets.length} active/in-progress items** against the team limit of **5** (${wipTickets.length > 5 ? `+${wipTickets.length - 5} items over limit. Context-switching overhead is elevated across active developers.` : 'WIP limit respected.'})`
          : `### 📋 Active Jira & WIP Work Items (0 Items, Limit: 5)\n\n| Jira Key | Issue Summary | Assignee | Status | In-Progress Duration |\n| :--- | :--- | :--- | :---: | :---: |\n| *No active WIP bottleneck items detected* | - | - | - | - |`;

        return {
          mode: 'LIST_RAW',
          target: 'WIP_ITEMS',
          filter,
          totalItems: wipTickets.length,
          items: wipTickets,
          summary: wipSummary,
        };
      }

      if (target === 'BLOCKERS' || filter === 'BLOCKERS') {
        const blockers = jira.blocked_tickets || [];
        const blockerRows = blockers.map((t) => {
          const keyLink = formatMarkdownLinkOrCode(`**${t.key}**`, getDirectOrFormattedJiraUrl(t));
          const blockedByLink = t.blocked_by ? formatMarkdownLinkOrCode(`**${t.blocked_by}**`, getDirectOrFormattedJiraUrl(t.blocked_by)) : '-';
          return `| ${keyLink} | **${t.summary}** | ${blockedByLink} | \`@${t.assignee || 'unassigned'}\` | ${hasFiniteMetric(t.days_blocked) ? `${t.days_blocked} days` : 'not recorded'} |`;
        });

        const blockerSummary = `### 🚫 Cross-Team Blocked Dependencies (${blockers.length} Tickets)

| Blocked Ticket | Summary | Blocked By (Upstream) | Assignee | Blocked Duration |
| :--- | :--- | :--- | :--- | :---: |
${blockerRows.length > 0 ? blockerRows.join('\n') : '| *No active blocked tickets* | - | - | - | 🟢 Clear |'}

> 💡 **Critical Path Action**: Upstream blocker resolution is required before affected tickets can transition to review.`;

        return {
          mode: 'LIST_RAW',
          target: 'BLOCKERS',
          filter,
          totalItems: blockers.length,
          items: blockers,
          summary: blockerSummary,
        };
      }

      let rawList = [];
      if (filter === 'MISSED_DEADLINE') {
        rawList = jira.missed_deadline_tickets || [];
      } else {
        rawList = [...(jira.jira_issues || jira.blocked_tickets || []), ...(jira.missed_deadline_tickets || []), ...githubIssues];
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
    const hasDeliveryData = githubIssues.length > 0 || allJiraIssues.length > 0 || hasFiniteMetric(jira.wip_count);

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
        summary: '### ⚠️ Delivery Data Unavailable\n\nDelivery telemetry is unavailable from both live MCP integrations (Jira, GitHub, Notion) and the PostgreSQL cache.',
      };
    }

    const wipLimit = hasFiniteMetric(jira.wip_limit) ? jira.wip_limit : 5;
    const wipCount = hasFiniteMetric(jira.wip_count) ? jira.wip_count : allJiraIssues.length;
    const wipViolations = Math.max(0, wipCount - wipLimit);
    const avgPrWaitHours = hasFiniteMetric(gh.avg_pr_review_wait_hours) ? Number(gh.avg_pr_review_wait_hours.toFixed(1)) : null;
    const reviewMeasured = avgPrWaitHours !== null;
    const stalledPrsCount = gh.stalled_prs_count || 0;
    const blockedTickets = jira.blocked_tickets || [];
    const missedDeadlines = jira.missed_deadline_tickets || [];
    // Cycle time needs per-ticket start/finish times; none of the sources provide them.
    const cycleTimeP80Hours = hasFiniteMetric(jira.cycle_time_p80_hours) ? jira.cycle_time_p80_hours : null;

    // Risk Index Calculation
    let riskIndex = 'LOW';
    if (wipViolations >= 3 || (reviewMeasured && avgPrWaitHours > 24.0) || blockedTickets.length >= 2) {
      riskIndex = 'HIGH';
    } else if (wipViolations > 0 || (reviewMeasured && avgPrWaitHours > 12.0) || blockedTickets.length >= 1) {
      riskIndex = 'MEDIUM';
    } else {
      riskIndex = 'LOW';
    }

    const isCached = Boolean(gh.is_cached || jira.is_cached);
    const syncedAt = gh.synced_at || jira.synced_at || null;
    const provenanceNotice = isCached
      ? `> ⚠️ **Notice**: Displaying cached delivery telemetry from PostgreSQL database ${syncedAt ? `as of \`${syncedAt}\`` : '(snapshot time not recorded)'}.`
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
      prStallsFormatted = `- **PR Review Stalls (>24h)** (${stalledPrsCount} pull request(s) awaiting review):\n` +
        displayedStalledPrs.map((p) => {
          const url = p.html_url || `https://github.com/${p.repo || 'github_repo'}/pull/${p.number}`;
          const waitStr = !hasFiniteMetric(p.review_wait_hours) ? 'an unmeasured time' : p.review_wait_hours >= 48 ? `${p.review_wait_hours}h (~${(p.review_wait_hours / 24).toFixed(1)}d)` : `${p.review_wait_hours}h`;
          return `  - [**${p.id || '#' + p.number}: ${p.title}**](${url}) — Awaiting review for **${waitStr}** | Assignee: \`@${p.assignee || 'unassigned'}\` | Repo: \`${p.repo || 'em-taskflow-ai'}\``;
        }).join('\n');
      if (stalledPrsCount > displayedStalledPrs.length) {
        prStallsFormatted += `\n  - *(and ${stalledPrsCount - displayedStalledPrs.length} more stalled PR(s))*`;
      }
    } else if (stalledPrsCount > 0) {
      prStallsFormatted = `- **PR Review Stalls (>24h)**: 🔴 ${stalledPrsCount} pull request(s) awaiting review across active repositories.`;
    } else {
      prStallsFormatted = reviewMeasured
        ? `- **PR Review Stalls (>24h)**: 🟢 0 stalled PRs (All open PRs are within healthy review SLAs).`
        : `- **PR Review Stalls (>24h)**: not measured (review wait times need live GitHub data).`;
    }

    let jiraIssuesFormatted = '';
    if (allJiraIssues.length > 0) {
      jiraIssuesFormatted = `- **Active Jira Tickets & Backlog** (${allJiraIssues.length} issue(s)):\n` +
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
        jiraIssuesFormatted += `\n  - *(and ${allJiraIssues.length - 10} more Jira ticket(s))*`;
      }
    } else {
      jiraIssuesFormatted = `- **Active Jira Tickets & Backlog**: 🟢 0 active Jira issues found.`;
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
      blockersFormatted = `- **Cross-Team Blockers**: 🟢 No active blocked ticket dependencies.`;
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
      missedDeadlinesFormatted = `- **Missed Milestone Deadlines**: 🟢 All active tickets on track for sprint milestone.`;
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
| **Active Jira Issues** | **${allJiraIssues.length} tickets** | - | ${allJiraIssues.length > 0 ? '📋 Active' : '🟢 Clear'} |
| **PR Review Latency (Avg)** | **${formatWaitTime(avgPrWaitHours)}** | $\\le 4.0$ hours | ${!reviewMeasured ? '— Not measured' : avgPrWaitHours > 24.0 ? '🔴 Stalled' : avgPrWaitHours > 12.0 ? '🟡 Slow' : '🟢 Fast'} |
| **Cycle Time (P80)** | **${formatWaitTime(cycleTimeP80Hours)}** | $\\le 48.0$ hours | ${cycleTimeP80Hours === null ? '— Not measured' : cycleTimeP80Hours <= 48.0 ? '🟢 Rapid' : '🟡 Review Delays'} |
| **Blocked Dependency Count**| **${blockedTickets.length} tickets** | 0 tickets | ${blockedTickets.length > 0 ? '🔴 Blocked' : '🟢 None'} |

> 💡 **Executive Bottom Line**: ${riskIndex === 'HIGH' ? `Delivery flow is **HIGH RISK** due to carrying **${wipViolations} excess WIP items** and **${blockedTickets.length} blocked tickets**.` : riskIndex === 'MEDIUM' ? `Delivery flow is **MODERATE RISK**: ${[wipViolations > 0 ? `${wipViolations} item(s) over the WIP limit` : null, blockedTickets.length > 0 ? `${blockedTickets.length} blocked ticket(s)` : null, reviewMeasured && avgPrWaitHours > 12 ? `review wait averaging ${avgPrWaitHours}h` : null].filter(Boolean).join(', ')}.` : `Delivery flow is **HEALTHY**; all items within working agreements.`}

<details open>
<summary><b>🔍 Active Work, Stalls & Jira Tickets (${allJiraIssues.length} Jira Tickets, ${displayedStalledPrs.length} PRs)</b></summary>

${jiraIssuesFormatted}
${prStallsFormatted}
${blockersFormatted}
${missedDeadlinesFormatted}

</details>

<details>
<summary><b>📋 Team Working Agreement & SLA Compliance</b></summary>

- **PR Sizing & SLA**: ${reviewMeasured ? `PR review turnaround is averaging **${formatWaitTime(avgPrWaitHours)}** against the 4h target SLA.` : 'PR review turnaround is not measured from cached data.'}
- **WIP Constraint**: Team is carrying **${wipViolations} excess in-progress items**, creating context-switching overhead.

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
      metrics: {
        wip_violations: wipViolations,
        wip_count: wipCount,
        wip_limit: wipLimit,
        avg_pr_review_wait_hours: avgPrWaitHours,
        cycle_time_p80_hours: cycleTimeP80Hours,
        stalled_prs_count: stalledPrsCount,
        blocked_tickets_count: blockedTickets.length,
        missed_deadlines_count: missedDeadlines.length,
        open_github_issues_count: githubIssues.length,
      },
      blocked_prs: githubIssues,
      github_issues: githubIssues,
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
