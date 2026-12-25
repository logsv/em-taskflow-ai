/**
 * Base Micro-Agent Factory & Shared Utilities (GoF Factory Method & Utility Pattern)
 * Standardizes agent compilation, MCP tool invocation with timeouts,
 * identity resolution, and repository config extraction across all 10 EM domain agents.
 */

import { createAgent } from 'langchain';
import { renderTemplate } from '@langchain/core/prompts';
import { getChatModel } from '../llm/index.js';
import settingsService from '../services/settingsService.js';
import identityService from '../services/identityService.js';
import { info, warn, debug } from '../utils/logger.js';
import { recordHandledError, swallow } from '../core/safe.js';
import { AppError } from '../core/errors.js';
import { cachedResultLabel, formatSnapshotTime } from '../mcp/baseToolHarness.js';

/**
 * GoF Factory Method: Instantiates and compiles a LangGraph domain micro-agent
 * with 1-tool bounding, custom tool support, and fallback model resiliency.
 *
 * @param {Object} config
 * @param {string} config.name - e.g. 'dora_agent', 'delivery_agent'
 * @param {import('@langchain/core/tools').StructuredTool} config.defaultTool
 * @param {any} config.promptTemplate
 * @param {Array<import('@langchain/core/tools').StructuredTool>} [config.customTools]
 * @param {Object} [config.options]
 * @returns {any} Compiled LangGraph agent
 */
export function createMicroAgent({ name, defaultTool, promptTemplate, customTools = null, options = {} }) {
  let llm = options.llm;
  if (!llm) {
    try {
      llm = getChatModel();
    } catch (e) {
      recordHandledError(`agent.baseAgent.createMicroAgent.${name}`, e);
      llm = createUnavailableModel(e);
    }
  }

  const tools = customTools && customTools.length > 0 ? customTools : [defaultTool];

  const agent = createAgent({
    model: llm,
    tools,
    name,
    // createAgent reads only systemPrompt; a `prompt` option is silently ignored.
    systemPrompt: systemPromptText(promptTemplate),
    ...(options.middleware ? { middleware: options.middleware } : {}),
  });

  return agent.graph;
}

/**
 * The agent's system prompt as text. Agent prompts are single system-message templates
 * without variables; a variable left unfilled throws here instead of reaching the model.
 * @param {any} promptTemplate a ChatPromptTemplate or a string
 * @returns {string | undefined}
 */
export function systemPromptText(promptTemplate) {
  if (!promptTemplate) return undefined;
  if (typeof promptTemplate === 'string') return promptTemplate;
  const parts = (promptTemplate.promptMessages || [])
    .map((m) => (m?.prompt?.template ? renderTemplate(m.prompt.template, m.prompt.templateFormat, {}) : ''))
    .filter(Boolean);
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * Stand-in for a chat model that could not be created. It never answers: every call fails with
 * LLM_UNAVAILABLE, which the error middleware turns into a neutral 503 ("language model unavailable").
 * @param {unknown} cause
 */
export function createUnavailableModel(cause) {
  const fail = async () => {
    throw new AppError('LLM_UNAVAILABLE', undefined, { cause });
  };
  const model = { invoke: fail, stream: fail, batch: fail, bindTools: () => model, withConfig: () => model };
  return model;
}

/**
 * Safely executes an MCP tool with standardized timeout race and JSON parsing.
 *
 * @param {string} toolName - e.g. 'jira_search', 'get_pull_requests', 'notion_search'
 * @param {Record<string, any>} params - tool input arguments
 * @param {number} [timeoutMs=8000] - timeout limit in ms. Remote MCP servers (Jira via
 *   Atlassian) take ~2.4–2.7 s per search; 8 s leaves room while still ending a hung call.
 * @returns {Promise<any>} Parsed tool output or null on failure/timeout
 */
export async function safeExecuteMCPTool(toolName, params = {}, timeoutMs = 8000) {
  try {
    const { executeMCPTool } = await import('../mcp/index.js');
    let timer;
    const res = await Promise.race([
      executeMCPTool(toolName, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP Tool '${toolName}' timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    if (!res) return null;

    if (typeof res === 'object') return res;
    if (typeof res === 'string' && res.trim().length > 0) {
      try {
        return JSON.parse(res);
      } catch {
        return res;
      }
    }
    return res;
  } catch (err) {
    debug({ module: 'baseAgent', action: 'safeExecuteMCPTool', toolName, err: err.message }, `MCP execution for ${toolName} yielded no live result`);
    return null;
  }
}

/**
 * Resolves repository owner, repository name, and combined repo_id string.
 *
 * @param {Record<string, any>} [inputArgs={}]
 * @returns {{ owner: string, repo: string, repoId: string }}
 */
export function resolveGithubTarget(inputArgs = {}) {
  const cachedGithub = settingsService.getCachedSettings()?.mcp?.github || {};
  const defaultOwner = cachedGithub.owner || process.env.GITHUB_OWNER || process.env.GITHUB_USERNAME || '';
  const defaultRepo = cachedGithub.repo || process.env.GITHUB_REPO || '';
  const fallbackRepoStr = defaultOwner && defaultRepo ? `${defaultOwner}/${defaultRepo}` : defaultRepo || '';
  const repoStr = inputArgs.repo_id && inputArgs.repo_id !== 'default' ? inputArgs.repo_id : fallbackRepoStr;

  let owner = defaultOwner;
  let repo = defaultRepo;

  if (repoStr.includes('/')) {
    const parts = repoStr.split('/');
    owner = parts[0] || defaultOwner || 'main';
    repo = parts[1] || defaultRepo || 'repo';
  } else if (repoStr) {
    repo = repoStr;
  }

  const repoId = owner && repo ? `${owner}/${repo}` : (repo || 'configured_repo');
  return { owner, repo, repoId };
}

/**
 * Resolves team member username for a specific tool (Jira, GitHub, Slack) or display profile.
 *
 * @param {string} [identifier] - Name, email, or engineer ID
 * @param {string} [toolType] - 'jira' | 'github' | 'slack' | 'notion'
 * @returns {Promise<{ member: any, toolUsername: string, displayName: string }>}
 */
export async function resolveMemberTarget(identifier, toolType = null) {
  const member = identifier
    ? ((await identityService.resolveMember(identifier)) || (await identityService.resolveMemberFromText(identifier)))
    : null;

  // Only an account recorded on the roster is searched for; an unknown name is never passed on.
  let toolUsername = null;
  if (member && toolType === 'github') toolUsername = member.githubUsername || null;
  else if (member && toolType) toolUsername = (await identityService.getToolUsernameForMember(member.id || identifier, toolType)) || null;
  return { member, toolUsername, displayName: member?.displayName || null };
}

const MAX_NAMES_IN_QUESTION = 10;

/**
 * The question to ask when a tool needs a person and none on the roster was named.
 * @param {string|null} [askedFor] the name that was given but is not on the roster
 * @returns {Promise<string>}
 */
export async function whichEngineerQuestion(askedFor = null) {
  const members = await identityService.getAllMembers().catch(swallow('agent.baseAgent.whichEngineerQuestion', []));
  const names = members.map((m) => m.displayName).filter(Boolean).slice(0, MAX_NAMES_IN_QUESTION);
  const problem = askedFor ? `"${askedFor}" is not in the team roster.` : 'No engineer was specified.';
  const choice = names.length > 0 ? ` Your team: ${names.map((n) => `**${n}**`).join(', ')}.` : '';
  return `${problem} Which engineer do you mean?${choice} Reply with the name, or add them in **Admin → Team**.`;
}

/**
 * Formats a standard provenance notice for audit/report summaries.
 *
 * @param {boolean} isCached
 * @param {string} syncedAt
 * @param {string} [liveSourceName='GitHub / Jira Live MCP']
 * @returns {string}
 */
export function createProvenanceNotice(isCached, syncedAt, liveSourceName = 'Live MCP integration') {
  // Cached data is the Redis copy of an earlier live result (at most 5 minutes old, ADR-010).
  return isCached
    ? `> ⚠️ **Notice**: Live source unavailable. ${cachedResultLabel(syncedAt)} (kept for at most 5 minutes).`
    : `> ✅ **Notice**: Fresh operational telemetry retrieved via ${liveSourceName} at \`${formatSnapshotTime(syncedAt) || 'an unrecorded time'}\`.`;
}

export default {
  createMicroAgent,
  safeExecuteMCPTool,
  resolveGithubTarget,
  resolveMemberTarget,
  createProvenanceNotice,
};
