/**
 * Notion MCP Tool Harness (GoF Adapter / Facade Pattern)
 * Declarative DynamicStructuredTools wrapping the unified NotionClient.
 */

import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import notionClient from "../integrations/clients/NotionClient.js";
import { MAX_PAGE, onlyRecords, queryRecords, readNotionTaskRecords, UNASSIGNED } from "../cache/recordStore.js";
import { info, warn, debug } from "../utils/logger.js";

/**
 * The filter that can be applied to these tasks, and what the reader must know about it. A task
 * without a due date or assignee cannot match, so leaving it out without a word would look like "none".
 */
export function notionTaskFilter(records, { overdue, due_within_days, priority, assignee, text }, mine) {
  const query = { ...(overdue ? { overdue } : {}), ...(due_within_days ? { due_within_days } : {}), ...(priority ? { priority } : {}), ...(text ? { text } : {}) };
  const notes = [];
  const without = (field, name) => {
    const count = records.filter((r) => !r[field]).length;
    if (count > 0) notes.push(`${count} of the ${records.length} open tasks have no ${name} and are left out.`);
  };
  if (overdue || due_within_days) without("due_date", "due date");
  if (priority) without("priority", "priority");
  if (text) notes.push(`Only tasks with "${text}" in the title are counted.`);
  if (assignee === UNASSIGNED) {
    query.assignee = assignee;
  } else if (mine && records.length > 0 && (!assignee || records.every((r) => !r.assignee))) {
    notes.push("It is not known which of these tasks are yours, so they are not limited to you.");
  } else if (assignee) {
    query.assignee = assignee;
    without("assignee", "assignee");
  }
  return { query, note: notes.join(" ") || undefined };
}

export function createNativeNotionTools() {
  const notionSearchTool = new DynamicStructuredTool({
    name: "notion_search",
    description: "Search Notion workspace for sprint goals, team working agreements, engineering SOPs, and meeting notes.",
    schema: z.object({
      query: z.string().optional().describe("Search query string"),
      edited_within_days: z.number().optional().describe("Return only results edited in this many days"),
    }),
    func: async ({ query, edited_within_days }) => {
      try {
        debug({ module: "notionMCP", action: "notion_search", query }, `Executing notion_search: query="${query}"`);
        const searchRes = await notionClient.search(query, {
          pageSize: edited_within_days ? 50 : 10,
          ...(edited_within_days ? { sort: { timestamp: "last_edited_time", direction: "descending" } } : {}),
        });
        // Also filtered here: the zero-setup Notion connection ignores the sort.
        const since = edited_within_days ? Date.now() - edited_within_days * 86400000 : null;
        const results = (searchRes?.results || [])
          .filter((r) => !since || Date.parse(r.last_edited_time) >= since)
          .slice(0, 10);

        const formatted = results.map((item) => {
          const titleProp = item.properties?.title || item.properties?.Name || item.properties?.Title;
          const title = titleProp?.title?.[0]?.plain_text || item.title?.[0]?.plain_text || "Untitled Page";
          return {
            id: item.id,
            object: item.object,
            title,
            url: item.url,
            last_edited_time: item.last_edited_time,
          };
        });

        return JSON.stringify({ results: formatted, source: "notion_live_api" }, null, 2);
      } catch (err) {
        warn({ module: "notionMCP", action: "notion_search_error", err: err.message }, "Notion search failed or unconfigured");
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "notion",
          reason: "NOTION_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Notion search failed: ${err.message}. Configure NOTION_API_KEY in Admin Settings.`,
          results: [],
        }, null, 2);
      }
    },
  });

  const notionGetPageTool = new DynamicStructuredTool({
    name: "notion_get_page",
    description: "Retrieve complete content, blocks, and headings from a specific Notion document.",
    schema: z.object({
      page_id: z.string().describe("Notion page ID or URL"),
    }),
    func: async ({ page_id }) => {
      try {
        debug({ module: "notionMCP", action: "notion_get_page", page_id }, `Executing notion_get_page: ${page_id}`);
        const pageData = await notionClient.getPageContent(page_id);
        if (!pageData) {
          throw new Error(`Page ${page_id} not found`);
        }

        const blocks = pageData.blocks || [];
        if (blocks.length > 0) {
          const markdownLines = blocks.map((b) => {
            const type = b.type;
            const text = b[type]?.rich_text?.[0]?.plain_text || "";
            if (type === "heading_1") return `# ${text}`;
            if (type === "heading_2") return `## ${text}`;
            if (type === "heading_3") return `### ${text}`;
            if (type === "bulleted_list_item") return `- ${text}`;
            if (type === "to_do") return `- [${b[type]?.checked ? "x" : " "}] ${text}`;
            if (type === "callout") return `> ℹ️ ${text}`;
            return text;
          }).filter(Boolean);
          return markdownLines.join("\n\n");
        }

        return `# ${pageData.title}\n\n*No block content found.*`;
      } catch (err) {
        warn({ module: "notionMCP", action: "notion_get_page_error", page_id, err: err.message }, `Unable to retrieve Notion page ${page_id}`);
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "notion",
          page_id,
          reason: "NOTION_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Unable to retrieve Notion page ${page_id}: ${err.message}. Configure NOTION_API_KEY in Admin Settings.`,
        });
      }
    },
  });

  const notionQueryDatabaseTool = new DynamicStructuredTool({
    name: "notion_query_database",
    description: "Query structured Notion database (e.g. OKRs, Roadmaps, Competency Matrix).",
    schema: z.object({
      database_id: z.string().describe("Notion database UUID"),
    }),
    func: async ({ database_id }) => {
      try {
        debug({ module: "notionMCP", action: "notion_query_database", database_id }, `Executing notion_query_database: ${database_id}`);
        const res = await notionClient.queryDatabase(database_id, { pageSize: 20 });
        const records = res?.results || [];
        return JSON.stringify({ database_id, records, cached_at: res?.cachedAt, source: "notion_live_api" }, null, 2);
      } catch (err) {
        warn({ module: "notionMCP", action: "notion_query_database_error", database_id, err: err.message }, `Notion query_database failed for ${database_id}`);
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "notion",
          database_id,
          reason: "NOTION_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Unable to query Notion database ${database_id}: ${err.message}. Configure NOTION_API_KEY in Admin Settings.`,
          records: [],
        }, null, 2);
      }
    },
  });

  const notionListTasksTool = new DynamicStructuredTool({
    name: "notion_list_tasks",
    description: "List the tasks that are not done in the workspace's Notion task databases.",
    schema: z.object({
      overdue: z.boolean().optional(),
      due_within_days: z.number().int().positive().optional(),
      assignee: z.string().optional().describe("Name of one person, or \"unassigned\""),
      priority: z.string().optional(),
      text: z.string().optional().describe("Words in the title"),
      only: z.array(z.string()).optional().describe("Links of the tasks to look at; the others are ignored"),
      mine: z.boolean().optional().describe("The assignee is the user"),
    }),
    func: async ({ mine, only, ...filter }) => {
      try {
        const read = await readNotionTaskRecords();
        const set = only ? onlyRecords(read, only) : read;
        const { query, note } = notionTaskFilter(set.records, filter, mine);
        // Exact counts over every matching task, and the most urgent of them (ADR-016).
        const found = queryRecords(set, { ...query, group_by: ["status", "priority"], sort_by: "priority", limit: MAX_PAGE });
        return JSON.stringify({
          total: found.found,
          counted: found.found,
          note,
          more: found.more,
          partial_reason: found.partialReason,
          counts: found.counts,
          read_at: found.readAt,
          record_ids: found.ids,
          tasks: found.records.map((r) => ({ title: r.title, status: r.status, priority: r.priority, due: r.due_date, assignee: r.assignee, url: r.url, database: r.database })),
          source: "notion_live_api",
        }, null, 2);
      } catch (err) {
        warn({ module: "notionMCP", action: "notion_list_tasks_error", err: err.message }, "Notion task databases could not be read");
        return JSON.stringify({
          status: "UNAVAILABLE",
          service: "notion",
          reason: "NOTION_NOT_CONFIGURED_OR_UNREACHABLE",
          message: `Notion tasks could not be read: ${err.message}`,
        }, null, 2);
      }
    },
  });

  return [notionSearchTool, notionGetPageTool, notionQueryDatabaseTool, notionListTasksTool];
}

let cachedTools = null;

export async function getNotionTools() {
  if (!cachedTools) {
    cachedTools = createNativeNotionTools();
    info({ module: "notionMCP", action: "getNotionTools", toolCount: cachedTools.length }, `Initialized ${cachedTools.length} Native Notion REST tools`);
  }
  return cachedTools;
}

export async function closeNotionMcp() {
  cachedTools = null;
}

export default getNotionTools;
