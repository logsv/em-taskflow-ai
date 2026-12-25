import { config, getMcpConfig } from "../config.js";
import { ChatOpenAI } from "@langchain/openai";
import { info, warn, error } from "../utils/logger.js";
import { traced } from "../utils/tracer.js";
import settingsService from "../services/settingsService.js";
import { swallow, recordHandledError } from '../core/safe.js';

let mcpTools = [];
let jiraMcpTools = [];
let notionMcpTools = [];
let githubMcpTools = [];
let googleMcpTools = [];
let slackMcpTools = [];
let llm = null;
let isInitialized = false;

export async function initializeMCP() {
  if (isInitialized) return;

  try {
    info("Initializing MCP MultiServer client...");

    const mcpConfig = getMcpConfig();
    info("MCP Configuration", {
      notion: mcpConfig?.notion?.enabled ? "Enabled" : "Disabled",
      jira: mcpConfig?.jira?.enabled ? "Enabled" : "Disabled",
      google: mcpConfig?.google?.enabled ? "Enabled" : "Disabled",
      slack: mcpConfig?.slack?.enabled ? "Enabled" : "Disabled",
    });

    const jiraModule = await import("./jira.js").catch((error) => {
      warn("Failed to load Jira MCP module", { err: error?.message || error });
      return null;
    });
    const notionModule = await import("./notion.js").catch((error) => {
      warn("Failed to load Notion MCP module", { err: error?.message || error });
      return null;
    });
    const githubModule = await import("./github.js").catch((error) => {
      warn("Failed to load GitHub MCP module", { err: error?.message || error });
      return null;
    });
    const googleModule = await import("./google.js").catch((error) => {
      warn("Failed to load Google MCP module", { err: error?.message || error });
      return null;
    });
    const slackModule = await import("./slack.js").catch((error) => {
      warn("Failed to load Slack MCP module", { err: error?.message || error });
      return null;
    });

    jiraMcpTools = jiraModule ? await loadTools("Jira", jiraModule.getJiraTools) : [];
    notionMcpTools = notionModule ? await loadTools("Notion", notionModule.getNotionTools) : [];
    githubMcpTools = githubModule ? await loadTools("GitHub", githubModule.getGithubTools) : [];
    googleMcpTools = googleModule ? await loadTools("Google", googleModule.getGoogleTools) : [];
    slackMcpTools = slackModule ? await loadTools("Slack", slackModule.getSlackTools) : [];
    mcpTools = [...jiraMcpTools, ...notionMcpTools, ...githubMcpTools, ...googleMcpTools, ...slackMcpTools];

    info(`Loaded MCP tools`, {
      total: mcpTools.length,
      jira: jiraMcpTools.length,
      github: githubMcpTools.length,
      notion: notionMcpTools.length,
      calendar: googleMcpTools.length,
      slack: slackMcpTools.length,
    });

    const llmConfig = config.llm;
    const openaiProvider = llmConfig.providers.openai;
    const openaiModelName = llmConfig.defaultModel || "gpt-4o-mini";
    if (openaiProvider.enabled && openaiProvider.apiKey) {
      try {
        llm = new ChatOpenAI({
          modelName: openaiModelName,
          openAIApiKey: openaiProvider.apiKey,
          configuration: {
            baseURL: openaiProvider.baseUrl,
          },
          temperature: 0.1,
        });
        info("Using OpenAI for MCP tool calling");
      } catch (error) {
        warn("OpenAI initialization failed, will use Ollama", { err: error?.message || error });
      }
    }

    isInitialized = true;
    info(`MCP MultiServer initialized`, { totalTools: mcpTools.length });
  } catch (err) {
    error("Failed to initialize MCP MultiServer", { err: err?.message || err });
    isInitialized = false;
  }
}

export function getMCPClient() {
  return null;
}

export function getMCPTools() {
  return mcpTools;
}

export function getJiraMCPTools() {
  return jiraMcpTools;
}

export function getNotionMCPTools() {
  return notionMcpTools;
}

export function getGithubMCPTools() {
  return githubMcpTools;
}

export function getMCPToolGroups() {
  const allTools = mcpTools || [];
  return {
    jiraTools: jiraMcpTools,
    githubTools: githubMcpTools,
    notionTools: notionMcpTools,
    calendarTools: googleMcpTools,
    slackTools: slackMcpTools,
    otherTools: allTools.filter(
      (tool) =>
        ![...jiraMcpTools, ...githubMcpTools, ...notionMcpTools, ...googleMcpTools, ...slackMcpTools].some((t) => t.name === tool.name),
    ),
  };
}

export function getMCPToolsByServer(serverName) {
  switch (serverName) {
    case "atlassian":
      return jiraMcpTools;
    case "notion":
      return notionMcpTools;
    case "github":
      return githubMcpTools;
    case "google":
      return googleMcpTools;
    case "slack":
      return slackMcpTools;
    default:
      return [];
  }
}

const describeMCPCall = (toolName, parameters) => ({ name: `mcp_${toolName}`, input: parameters });

export const executeMCPTool = traced(describeMCPCall, async (toolName, parameters) => {
  try {
    // Domain harnesses can be invoked outside the supervisor during recovery.
    // Ensure their MCP dependencies have been loaded before resolving a tool.
    await ensureMCPReady();
    info(`Executing MCP tool`, { toolName });
    let tool =
      jiraMcpTools.find((t) => t.name === toolName) ||
      notionMcpTools.find((t) => t.name === toolName) ||
      githubMcpTools.find((t) => t.name === toolName) ||
      googleMcpTools.find((t) => t.name === toolName) ||
      slackMcpTools.find((t) => t.name === toolName);

    // Atlassian MCP servers do not share one stable search-tool name. Resolve
    // the Delivery harness capability within its server group, never globally.
    if (!tool && toolName === "jira_search") {
      tool = jiraMcpTools.find((candidate) =>
        /search|jql|issue/.test(String(candidate?.name || "").toLowerCase()),
      );
    }
    if (!tool && (/calendar/i.test(toolName) || toolName === "list_events")) {
      tool = googleMcpTools.find((candidate) =>
        candidate?.name === "get_calendar_events" || /calendar/i.test(String(candidate?.name || "").toLowerCase()),
      );
    }
    if (!tool) {
      const available = [...jiraMcpTools, ...notionMcpTools, ...githubMcpTools, ...googleMcpTools, ...slackMcpTools]
        .map((candidate) => candidate.name)
        .filter(Boolean);
      throw new Error(`Tool '${toolName}' not found. Available tools: ${available.join(", ") || "none"}`);
    }
    const result = await tool.invoke(parameters);
    info(`MCP tool completed`, { toolName });
    return result;
  } catch (err) {
    error(`MCP tool failed`, { toolName, err: err?.message || err });
    throw err;
  }
});

export function getMCPLLM() {
  return llm;
}

export function getGoogleMCPTools() {
  return googleMcpTools;
}

export function getSlackMCPTools() {
  return slackMcpTools;
}

export function isMCPReady() {
  return isInitialized && mcpTools.length > 0;
}

export async function getMCPServerStatus() {
  return {
    notion: { connected: notionMcpTools.length > 0, toolCount: notionMcpTools.length },
    github: { connected: githubMcpTools.length > 0, toolCount: githubMcpTools.length },
    atlassian: { connected: jiraMcpTools.length > 0, toolCount: jiraMcpTools.length },
    google: { connected: googleMcpTools.length > 0, toolCount: googleMcpTools.length },
    slack: { connected: slackMcpTools.length > 0, toolCount: slackMcpTools.length },
  };
}

export async function getMCPHealthStatus() {
  return {
    healthy: isInitialized && mcpTools.length > 0,
    servers: await getMCPServerStatus(),
    totalTools: mcpTools.length,
    llmAvailable: llm !== null,
  };
}

export async function reconnectMCP() {
  info("Reconnecting MCP servers...");

  try {
    await closeMCP();
    await initializeMCP();
  } catch (err) {
    error("MCP reconnection failed", { err: err?.message || err });
    throw err;
  }
}

export async function closeMCP() {
  const jiraModule = await import("./jira.js").catch(swallow('mcp.index.closeMCP', null));
  const notionModule = await import("./notion.js").catch(swallow('mcp.index.closeMCP', null));
  const githubModule = await import("./github.js").catch(swallow('mcp.index.closeMCP', null));
  const googleModule = await import("./google.js").catch(swallow('mcp.index.closeMCP', null));
  const slackModule = await import("./slack.js").catch(swallow('mcp.index.closeMCP', null));

  const closers = [];
  if (jiraModule?.closeJiraMcp) closers.push(jiraModule.closeJiraMcp());
  if (notionModule?.closeNotionMcp) closers.push(notionModule.closeNotionMcp());
  if (githubModule?.closeGithubMcp) closers.push(githubModule.closeGithubMcp());
  if (googleModule?.closeGoogleMcp) closers.push(googleModule.closeGoogleMcp());
  if (slackModule?.closeSlackMcp) closers.push(slackModule.closeSlackMcp());
  if (closers.length) {
    await Promise.all(closers);
  }

  isInitialized = false;
  mcpTools = [];
  jiraMcpTools = [];
  notionMcpTools = [];
  githubMcpTools = [];
  googleMcpTools = [];
  slackMcpTools = [];
  llm = null;
}

export async function ensureMCPReady() {
  if (!isInitialized) {
    await initializeMCP();
  }
}

export function sanitizeToolInput(input, toolName = "") {
  if (!input || typeof input !== "object") return input;
  const clean = { ...input };
  if (clean.q && !clean.query) clean.query = clean.q;

  for (const [key, val] of Object.entries(clean)) {
    if (
      val === "null" ||
      val === "undefined" ||
      val === "none" ||
      val === null ||
      val === undefined ||
      (typeof val === "string" && val.trim() === "")
    ) {
      delete clean[key];
    } else if (
      typeof val === "string" &&
      (key === "page" || key === "perPage" || key === "per_page" || key === "limit" || key === "issue_number" || key === "number") &&
      !isNaN(val) &&
      val.trim() !== ""
    ) {
      clean[key] = Number(val);
    }
  }

  // GitHub MCP Tool Sanitizations for local 3B LLM param mismatch
  const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
  const activeOwner = cachedGithub.owner || process.env.GITHUB_OWNER || process.env.GITHUB_USERNAME || "";
  const activeRepo = cachedGithub.repo || process.env.GITHUB_REPO || "";

  if (toolName === "search_issues" || toolName?.includes("search_issue")) {
    delete clean.owner;
    delete clean.repo;
    delete clean.perPage;
    delete clean.per_page;
    if (clean.sort === "best_match" || (clean.sort && !["comments", "reactions", "created", "updated"].includes(clean.sort))) {
      delete clean.sort;
    }
    delete clean.order;

    let q = typeof clean.query === "string" ? clean.query : (clean.q || clean.search || clean.issue || "");
    q = q.replace(/title:\s*issue/gi, "").replace(/status:\s*open/gi, "is:open").trim();
    if (q && activeOwner && !q.includes("user:") && !q.includes("org:") && !q.includes("repo:")) {
      if (activeRepo) {
        q = `${q} repo:${activeOwner}/${activeRepo}`;
      } else {
        q = `${q} user:${activeOwner}`;
      }
    }
    if (q) clean.query = q;
    else delete clean.query;
  }

  if (toolName === "issue_read" || toolName === "get_issue" || toolName?.includes("issue_read")) {
    if (!clean.owner && activeOwner) clean.owner = activeOwner;
    if (!clean.repo && activeRepo) clean.repo = activeRepo;
    if (!clean.issue_number && clean.number) clean.issue_number = clean.number;
  }

  if (toolName === "list_issues" || toolName?.includes("list_issue")) {
    if (!clean.owner && activeOwner) clean.owner = activeOwner;
    if (!clean.repo && activeRepo) clean.repo = activeRepo;
    delete clean.field_filters;
    delete clean.orderBy;
    delete clean.direction;
    delete clean.method;
    if (typeof clean.labels === "string") {
      delete clean.labels;
    }
  }

  if (toolName === "get_dora_events" || toolName?.includes("dora_events")) {
    if (!clean.owner && activeOwner) clean.owner = activeOwner;
    if (!clean.repo && activeRepo) clean.repo = activeRepo;
    if (!clean.time_window) clean.time_window = "30d";
  }

  if (toolName === "jira_search" || toolName?.includes("jira_search")) {
    delete clean.owner;
    delete clean.repo;
  }

  if (toolName === "jira_get_issue" || toolName?.includes("jira_get_issue")) {
    if (!clean.issue_key && clean.key) clean.issue_key = clean.key;
  }

  if (toolName === "notion_get_page" || toolName?.includes("notion_get_page")) {
    if (!clean.page_id && clean.id) clean.page_id = clean.id;
  }

  if (toolName === "slack_search_messages" || toolName?.includes("slack_search")) {
    if (!clean.query && clean.q) clean.query = clean.q;
  }

  if (toolName === "slack_post_message" || toolName?.includes("slack_post")) {
    if (!clean.message && clean.text) clean.message = clean.text;
  }

  return clean;
}

/** What each read cannot run without (any one of the listed fields). The caller (or the user) supplies it; it is never made up. */
const REQUIRED_TOOL_INPUT = {
  search_issues: ["query"],
  issue_read: ["issue_number"],
  jira_search: ["jql"],
  jira_get_issue: ["issue_key"],
  notion_search: ["query", "edited_within_days"],
  notion_get_page: ["page_id"],
  slack_search_messages: ["query", "channel", "oldest"],
};

/** An INVALID_INPUT answer naming what is missing, or null when the call can run. */
export function missingToolInput(toolName, input) {
  const fields = REQUIRED_TOOL_INPUT[toolName];
  let message = null;
  if (fields && !fields.some((field) => input?.[field])) {
    message = `${fields.join(" or ")} is required. Take it from the conversation or ask the user for it; do not guess.`;
  } else if (toolName === "search_issues" && !/\b(is|type):(issue|pr|pull-request)\b/i.test(input.query)) {
    // GitHub answers 422 to a search that names no type.
    message = "Say what to search for: add is:issue for issues or is:pr for pull requests to the query.";
  }
  return message ? JSON.stringify({ status: "INVALID_INPUT", tool: toolName, message }) : null;
}

export function wrapToolForResiliency(tool) {
  if (!tool) return tool;
  const originalCall = tool.call;
  const originalInvoke = tool.invoke;

  tool.invoke = async function (input, config) {
    const cleanInput = sanitizeToolInput(input, tool.name);
    const missing = missingToolInput(tool.name, cleanInput);
    if (missing) return missing;
    const startTime = Date.now();
    try {
      const result = await originalInvoke.call(this, cleanInput, config);
      info(`MCP Tool execution completed`, { toolName: tool.name, latencyMs: Date.now() - startTime, success: true });
      return result;
    } catch (err) {
      error(`MCP Tool execution failed`, { toolName: tool.name, latencyMs: Date.now() - startTime, err: err?.message || String(err) });
      return `Error executing tool ${tool.name}: ${err?.message || err || "unknown error"}`;
    }
  };

  if (originalCall) {
    tool.call = async function (input, config) {
      const cleanInput = sanitizeToolInput(input, tool.name);
      const missing = missingToolInput(tool.name, cleanInput);
      if (missing) return missing;
      const startTime = Date.now();
      try {
        const result = await originalCall.call(this, cleanInput, config);
        info(`MCP Tool execution completed`, { toolName: tool.name, latencyMs: Date.now() - startTime, success: true });
        return result;
      } catch (err) {
        error(`MCP Tool execution failed`, { toolName: tool.name, latencyMs: Date.now() - startTime, err: err?.message || String(err) });
        return `Error executing tool ${tool.name}: ${err?.message || err || "unknown error"}`;
      }
    };
  }

  return tool;
}

async function loadTools(name, getToolsFn) {
  try {
    const tools = await getToolsFn();
    return tools.map(wrapToolForResiliency);
  } catch (err) {
    warn(`${name} MCP tools unavailable`, { err: err?.message || err });
    return [];
  }
}

export { createDeterministicToolHarness, commonHarnessSchema } from './baseToolHarness.js';
