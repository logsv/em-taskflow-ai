/**
 * Jira MCP Tool Harness (GoF Adapter / Facade Pattern)
 * Declarative DynamicStructuredTools wrapping the unified JiraClient.
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import jiraClient from "../integrations/clients/JiraClient.js";
import { onlyRecords, queryRecords, readJiraRecords, RecordQuery } from "../cache/recordStore.js";
import { info, warn, debug } from "../utils/logger.js";

const OPEN_TICKETS_JQL = "statusCategory != Done ORDER BY updated DESC";

/**
 * Exact counts over every matching ticket and the most urgent `limit` of them (ADR-016). With
 * `openFilter` the kept set of all open tickets answers; when that set is not whole, `jql` is searched.
 * `only` limits both to these keys.
 */
async function searchEveryTicket(jql, openFilter, limit, only) {
  const open = openFilter ? await readJiraRecords(OPEN_TICKETS_JQL) : null;
  const useOpen = open && !open.more;
  const read = useOpen ? open : await readJiraRecords(jql);
  const set = only ? onlyRecords(read, only) : read;
  const found = queryRecords(set, { ...(useOpen ? openFilter : {}), group_by: ["status", "priority", "assignee"], sort_by: "priority", limit });
  return {
    total: set.more ? Math.max(set.total, found.found) : found.found,
    counted: found.found,
    more: found.more,
    partial_reason: found.partialReason,
    counts: found.counts,
    read_at: found.readAt,
    record_ids: found.more ? undefined : found.ids, // a part of them would pass for all
    issues: found.records.map((r) => ({ key: r.ref, summary: r.title, status: r.status || "Unknown", assignee: r.assignee || "unassigned", due_date: r.due_date, priority: r.priority, blocked_by: r.blocked_by })),
    source: "jira_live_api",
  };
}

/** The report on each active sprint, or why there is none. Counts and sums are made here, not by the model. */
function sprintReport({ sprints, boards, estimation_field: field, source }, asked) {
  if (boards?.length > 1) return { status: "SEVERAL_BOARDS", boards, message: `Several boards can have sprints: ${boards.join(", ")}. Set the project key in Admin Settings to a project with a single board.` };
  if (boards) return { status: "NO_SPRINT_BOARD", message: "Jira has no board with sprints for this project." };
  if (sprints.length === 0) return { status: "NO_ACTIVE_SPRINT", message: source === "search" ? "No tickets are in an active sprint." : "The board has no active sprint." };
  const words = (text) => String(text || "").toLowerCase().split(/\s+/).filter(Boolean);
  const anyActive = /^(active|current|open|this|ongoing)/i.test(asked.trim());
  const chosen = sprints.filter((s) => anyActive || words(asked).every((w) => words(s.name).includes(w)));
  if (chosen.length === 0) {
    const names = sprints.map((s) => s.name);
    return { status: "NOT_AN_ACTIVE_SPRINT", active_sprints: names, message: `"${asked}" is not active, and only active sprints can be reported: ${names.join(", ")}.` };
  }

  const isDone = (i) => i.fields?.status?.statusCategory?.key === "done";
  const points = (list) => Math.round(list.reduce((sum, i) => sum + (Number(i.fields?.[field]) || 0), 0) * 100) / 100;
  const notes = [];
  if (chosen.some((s) => s.more)) notes.push("Jira has more tickets than were read, so every count is a minimum.");
  if (field) notes.push("committed_points are the points of all tickets in the sprint now, including any added after it started.");
  else notes.push(source === "search" ? "Points are not available: the one-click Jira connection cannot read which field the board estimates in." : "Points are not available: the board has no estimation field.");
  return {
    sprints: chosen.map(({ name, start_date, end_date, issues, more }) => {
      const byStatus = {};
      for (const i of issues) {
        const status = i.fields?.status?.name || "Unknown";
        byStatus[status] = (byStatus[status] || 0) + 1;
      }
      const done = issues.filter(isDone);
      return {
        name, start_date, end_date,
        tickets: { total: issues.length, done: done.length, by_status: byStatus },
        points: field ? { committed_points: points(issues), completed_points: points(done), tickets_without_points: issues.filter((i) => typeof i.fields?.[field] !== "number").length } : null,
        more,
      };
    }),
    notes,
  };
}

export function createNativeJiraTools() {
  const jiraSearchTool = new DynamicStructuredTool({
    name: "jira_search",
    description: "Search Jira issues using JQL (Jira Query Language) across projects, backlog, and active sprints.",
    schema: z.object({
      jql: z.string().describe("JQL query string, e.g. status in ('To Do', 'In Progress', 'Blocked', 'Backlog')"),
      max_results: z.number().default(20).describe("Maximum issues to return"),
      full: z.boolean().optional().describe("Read every match and count them; max_results still limits the issues returned"),
      only: z.array(z.string()).optional().describe("With full: count and return only the issues with these keys"),
      open_filter: RecordQuery.partial().optional().describe("With full: the same search as a filter on all open tickets"),
    }),
    func: async ({ jql, max_results = 20, full, open_filter, only }) => {
      try {
        debug({ module: "jiraMCP", action: "jira_search", jql }, `Executing jira_search: jql="${jql}"`);
        if (full) return JSON.stringify(await searchEveryTicket(jql, open_filter, max_results, only), null, 2);
        const searchRes = await jiraClient.searchJql(jql, { maxResults: max_results });
        const issues = searchRes?.issues || [];

        const formatted = issues.map((i) => {
          const blockedBy = (i.fields?.issuelinks || [])
            .filter((l) => l.type?.inward === "is blocked by" && l.inwardIssue)
            .map((l) => l.inwardIssue.key);
          return {
            key: i.key,
            summary: i.fields?.summary || "",
            status: i.fields?.status?.name || "Unknown",
            assignee: i.fields?.assignee?.displayName || "unassigned",
            due_date: i.fields?.duedate || null,
            priority: i.fields?.priority?.name || null,
            blocked_by: blockedBy.length > 0 ? blockedBy.join(", ") : null,
          };
        });

        return JSON.stringify({
          total: searchRes?.total ?? formatted.length,
          // Jira has more matches than these, even when it gives no total.
          more: searchRes?.isLast === false || Boolean(searchRes?.nextPageToken),
          issues: formatted,
          source: "jira_live_api",
        }, null, 2);
      } catch (err) {
        warn({ module: "jiraMCP", action: "jira_search_error", err: err.message }, "Jira search failed or unconfigured");
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "jira",
          reason: "JIRA_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Jira search failed: ${err.message}. Configure JIRA_BASE_URL and API tokens in Admin Settings.`,
        }, null, 2);
      }
    },
  });

  const jiraGetIssueTool = new DynamicStructuredTool({
    name: "jira_get_issue",
    description: "Read details of a specific Jira issue by issue key (e.g. ENG-104, SCRUM-28).",
    schema: z.object({
      issue_key: z.string().describe("Jira issue key, e.g. ENG-104, SCRUM-28"),
    }),
    func: async ({ issue_key }) => {
      try {
        debug({ module: "jiraMCP", action: "jira_get_issue", issue_key }, `Executing jira_get_issue: ${issue_key}`);
        const item = await jiraClient.getIssue(issue_key);
        if (!item) {
          throw new Error(`Issue ${issue_key} not found`);
        }
        return JSON.stringify({
          key: item.key,
          summary: item.fields?.summary,
          status: item.fields?.status?.name,
          assignee: item.fields?.assignee?.displayName,
          description: item.fields?.description,
          priority: item.fields?.priority?.name,
          due_date: item.fields?.duedate,
          blocked_by: item.fields?.issuelinks?.find((l) => l.type?.inward === "is blocked by")?.inwardIssue?.key || null,
          source: "jira_live_api",
        }, null, 2);
      } catch (err) {
        warn({ module: "jiraMCP", action: "jira_get_issue_error", issue_key, err: err.message }, `Unable to retrieve Jira issue ${issue_key}`);
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "jira",
          key: issue_key,
          reason: "JIRA_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Unable to retrieve Jira issue ${issue_key}: ${err.message}. Configure Jira URL and credentials in Admin Settings.`,
        }, null, 2);
      }
    },
  });

  const jiraGetSprintReportTool = new DynamicStructuredTool({
    name: "jira_get_sprint_report",
    description: "Get each active sprint's name, dates, tickets by status and story points.",
    schema: z.object({
      sprint_id: z.string().default("active").describe("For how a sprint is going, not for its tickets: 'active', or the name of the sprint the request names"),
    }),
    func: async ({ sprint_id = "active" }) => {
      try {
        return JSON.stringify({ ...sprintReport(await jiraClient.getActiveSprints(), sprint_id), source: "jira_live_api" }, null, 2);
      } catch (err) {
        warn({ module: "jiraMCP", action: "jira_get_sprint_report_error", err: err.message }, "Unable to read the active sprints");
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "jira",
          reason: "JIRA_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Unable to read the active sprints: ${err.message}. Check the Jira connection in Admin Settings.`,
        }, null, 2);
      }
    },
  });

  return [jiraSearchTool, jiraGetIssueTool, jiraGetSprintReportTool];
}

let cachedTools = null;

export async function getJiraTools() {
  if (!cachedTools) {
    cachedTools = createNativeJiraTools();
    info({ module: "jiraMCP", action: "getJiraTools", toolCount: cachedTools.length }, `Initialized ${cachedTools.length} Native Jira REST tools`);
  }
  return cachedTools;
}

export async function closeJiraMcp() {
  cachedTools = null;
}

export default getJiraTools;
