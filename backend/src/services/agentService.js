import ragService from "../rag/index.js";
import { RELATED_PASSAGE_SIMILARITY } from "../rag/retriever.js";
import { ensureLLMReady, getChatModel, getLLMStatus } from "../llm/index.js";
import { executeAgentQuery, readIntegrations, checkAgentReadiness, getAgentTools, RAG_TOOL_NAME } from "../agent/graph.js";
import identityService from "./identityService.js";
import { getRuntimeConfig } from "../config.js";
import { getRouterChain } from "../agent/llmRouter.js";
import { getGithubMCPTools, getGoogleMCPTools, getJiraMCPTools, getNotionMCPTools } from "../mcp/index.js";
import { composeFinalAnswer } from "../agent/summaryAgent.js";
import { runCapabilityPipeline } from "../pipeline/capabilityPipeline.js";
import { listCapabilities, requiredIntegrations } from "../capabilities/registry.js";
import { checkIntegrationAccess, describeBlockedIntegrations } from "../mcp/integrationAuth.js";
import { applyFigureCheck, evidenceTextsFromDocs } from "../pipeline/verifier.js";
import { getTracerCallbacks, tracedRequest } from "../utils/tracer.js";
import { info, warn, error } from "../utils/logger.js";
import { hasKeyword } from "../utils/keywords.js";
import { swallow, recordHandledError } from '../core/safe.js';
import { classifyError } from '../core/errors.js';
import { buildAttachmentContext } from './attachmentContext.js';
import { threadContextFor, standaloneSearchQuery } from './threadContext.js';
import {
  asksDocumentLibrary, attachmentPlan, documentsNamedBy, isOverviewQuestion, mentionsDocument, threadAttachmentUse,
} from './documentFollowUp.js';
import { findEngineerName } from './preRouterRewriter.js';
import { whichEngineerQuestion } from '../agent/baseAgent.js';
import { buildTeam } from '../agent/teamReport.js';
import { understandRequest } from '../agent/understandRequest.js';
import { DIRECT_ANSWER_PROMPT, EARLIER_ATTACHMENT_PROMPT } from "../agent/prompts.js";

const VALID_DOMAINS = new Set([
  "dora", "delivery", "sbi", "people", "sprint", "retro", "roadmap", "okr", "sop", "critic",
  "jira", "github", "notion", "calendar", "slack", "rag"
]);
const TRANSFER_TOOL_PREFIX = "transfer_";

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

// The asker as the subject of the question ("my career growth", "feedback for me"), not "my team" / "my report".
// "show me ..." asks for something; it is not about the asker.
const SELF_REFERENCE_RE = /(?<!\b(?:show|give|tell|help|send|get|let|remind)\s)\b(me|myself)\b|\bmy\b(?!\s+(team|teams|org|organization|direct|reports?|engineers?|squad|group|devs?|developers?|people|staff)\b)/i;

/** True when the text refers to the person asking (the signed-in owner). */
export function isSelfReference(text) {
  return SELF_REFERENCE_RE.test(String(text || ''));
}

// A reply this short, after the assistant asked which engineer was meant, answers that question
// rather than starting a new one ("Check for @logsv", "Alex Kumar").
const PENDING_REPLY_MAX_WORDS = 6;

// "our on-call lead", "a senior developer": a person described by role. The roster holds names, so this
// is never matched to someone; the answer covers the team. Plain "the engineer" is a reference to the thread.
const ROLE_REFERENCE_RE = /\b(?:for|about|with|to|on|of|is|are|how)\s+(?:the|our|my|a|an)\s+(?!same\b|current\b)(?:(?:[\w-]+\s+){1,2}(?:engineer|developer|dev)|(?:[\w-]+\s+){0,2}(?:lead|manager|architect|designer|tester|intern))\b/i;

/** The person as the text describes them ("for our senior developer"), or null. */
function roleReference(text) {
  return String(text || '').match(ROLE_REFERENCE_RE)?.[0] || null;
}

/** True when the text points at a person by role instead of by name. */
export function isRoleReference(text) {
  return roleReference(text) !== null;
}

// Capitalised words that are not a person's name, so a question containing them still names no one.
const NOT_A_PERSON_RE = /^(on-call|situation|behaviou?r|impact|staff|senior|principal|junior|mid|engineers?|engineering|developers?|managers?|lead|team|level|people|career|growth|feedback|sprint|delivery|google|calendar|jira|github|notion|slack|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december)$/i;
const PERSON_PRONOUN_RE = /\b(?:he|him|his|she|her|hers)\b|\b(?:for|about|with|to) them\b/i;

/** The name or handle a question gives for a person, on the roster or not, or null. */
function personNamedIn(query) {
  const name = findEngineerName(query);
  return name && !NOT_A_PERSON_RE.test(name) ? name : null;
}

/** True when a question seems to be about one person, even if it is unclear who. */
function pointsAtOnePerson(query) {
  const text = String(query || '');
  const capitalised = [...text.matchAll(/(?<=[\w,:]\s)[A-Z][a-z]{2,}\b/g)].map((m) => m[0]);
  return !!personNamedIn(text) || PERSON_PRONOUN_RE.test(text) || capitalised.some((w) => !NOT_A_PERSON_RE.test(w));
}

// Replies to "which engineer?" that are not a name.
const NOT_A_NAME_RE = /^(yes|yeah|yep|no|nope|ok|okay|sure|cancel|stop|skip|never\s?mind|thanks|thank you|hi|hello|help|confirm|proceed|go ahead|anyone|no one|nobody|all|everyone)\b/i;

/** What to resume when the next turn names the engineer this question was missing. */
function pendingEngineerRequest(query, routingPlan) {
  return { query, routingPlan, missing: ["engineer"] };
}

function stableHash(input) {
  const text = String(input || "");
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash >>> 0);
}

export class LangGraphAgentService {
  constructor() {
    this.initialized = false;
    this.tools = [];
    this.ragEnabled = false;
    this.domainToolNames = {
      dora: new Set(["calculate_dora_metrics", "transfer_to_dora_agent"]),
      delivery: new Set(["analyze_delivery_bottlenecks", "transfer_to_delivery_agent", "search_issues", "get_pull_requests"]),
      sbi: new Set(["format_sbi_feedback", "transfer_to_sbi_agent", "slack_search_messages"]),
      people: new Set(["analyze_personnel_growth", "transfer_to_people_agent"]),
      sprint: new Set(["calculate_sprint_plan", "transfer_to_sprint_agent"]),
      retro: new Set(["generate_sprint_retro", "transfer_to_retro_agent", "slack_search_messages", "slack_post_message"]),
      roadmap: new Set(["get_roadmap_alignment", "transfer_to_roadmap_agent"]),
      okr: new Set(["evaluate_okr_progress", "transfer_to_okr_agent"]),
      sop: new Set(["query_sop_compliance", "transfer_to_sop_agent"]),
      critic: new Set(["audit_em_report", "transfer_to_critic_agent"]),
      // `<integration>_read` is the one tool of each integration worker agent (ADR-012).
      jira: new Set(["jira_search", "jira_read", "transfer_to_jira_agent"]),
      github: new Set(["search_issues", "issue_read", "get_pull_requests", "get_dora_events", "github_read", "transfer_to_github_agent"]),
      notion: new Set(["notion_search", "notion_read", "transfer_to_notion_agent"]),
      calendar: new Set(["get_calendar_events", "get_event_details", "calendar_read", "transfer_to_calendar_agent"]),
      slack: new Set(["slack_search_messages", "slack_post_message", "slack_list_channels", "slack_read", "transfer_to_slack_agent"]),
      rag: new Set([RAG_TOOL_NAME]),
    };
    this.runtimeMetrics = {
      totalQueries: 0,
      routerQueries: 0,
      enforcedQueries: 0,
      shadowQueries: 0,
      offQueries: 0,
      toolGroundedRequired: 0,
      toolGroundedMet: 0,
      unwantedRagInvocations: 0,
      lowConfidenceClarifications: 0,
    };
  }

  async initialize() {
    if (this.initialized) {
      return;
    }

    await ensureLLMReady();

    const runtime = getRuntimeConfig();
    const ragStatus = await ragService.getStatus().catch(swallow('services.agentService', { initialized: false }));
    // Enabled, not "reachable now": this runs once, and a search that fails says so itself.
    this.ragEnabled = !!ragStatus.initialized;

    if (runtime.mode === "full") {
      const readiness = await checkAgentReadiness();
      if (!readiness.ready) {
        throw new Error(`Agent not ready: ${readiness.error || "unknown error"}`);
      }
      const { tools } = await getAgentTools();
      this.tools = tools;
      this.refreshDomainToolMap();
    }

    this.initialized = true;
  }

  async processQuery(userQuery, options = {}) {
    return tracedRequest(userQuery, options, () => this.answerQuery(userQuery, options));
  }

  async answerQuery(userQuery, options) {
    if (!this.initialized) {
      await this.initialize();
    }
    await this.ensureLlmReadyForQuery();

    this.runtimeMetrics.totalQueries += 1;
    const startTime = Date.now();

    const trace = options.trace || null;
    options.messages = Array.isArray(options.messages) ? options.messages : (Array.isArray(options.history) ? options.history : []);

    const runtime = getRuntimeConfig();
    const routerRuntime = runtime.router || {};
    const ragMode = options.ragMode === "advanced" ? "advanced" : "baseline";
    const mcpReady = runtime.mode === "full" && this.tools.length > 0;
    const rollout = this.getRolloutDecision(options.threadId || userQuery, routerRuntime);

    const decision = {
      selectedPath: "llm-only",
      mcpReady,
      ragMode,
      ragHit: false,
      toolsUsed: [],
      provenance: [],
      routingPlan: null,
      rollout,
      policy: {
        violations: [],
        missingDomains: [],
        unexpectedDomains: [],
        invokedDomains: [],
      },
      reasons: [],
      needsClarification: false,
    };

    let queryToRun = userQuery;
    let bypassConfidenceCheck = false;
    let routingPlan = null;

    info("Agent query execution started", {
      threadId: options.threadId || null,
      mode: options.mode || "advanced",
      querySnippet: userQuery.slice(0, 50),
    });

    let result;
    if (runtime.mode === "rag_only") {
      const plan = await this.routeQueryPlan(userQuery, runtime.mode, options);
      decision.routingPlan = plan;
      this.runtimeMetrics.routerQueries += 1;
      result = await this.runRagOnlyPath(userQuery, ragMode, decision, options);
    } else {
      // Router rollout "off"/"shadow" used to run an all-domains supervisor; the planner is now
      // always enforced. The setting is still reported so a stale config is visible.
      if (rollout.mode !== "enforced" && rollout.mode !== "on") decision.reasons.push(`router_rollout_${rollout.mode}_ignored`);
      // Enforced mode
      const resumed = await this.resumePendingRequest(userQuery, options);
      if (resumed?.unknownName) {
        decision.reasons.push("engineer_not_in_roster");
      } else if (resumed) {
        // The previous answer asked which engineer was meant and this turn names one: re-run the
        // original question with its saved plan for that engineer.
        queryToRun = resumed.query;
        routingPlan = resumed.routingPlan;
        bypassConfidenceCheck = true;
        options.entities = { ...(options.entities || {}), engineer: resumed.engineer };
        decision.reasons.push("resumed_pending_request");
      } else if ((result = await this.resumePendingDocument(userQuery, decision, options))) {
        queryToRun = options.pendingRequest.query;
        routingPlan = options.pendingRequest.routingPlan;
      } else if (options.threadId) {
        const isConfirmation = ["yes", "yeah", "sure", "ok", "yep", "confirm", "proceed", "go ahead", "y"].includes(userQuery.toLowerCase().trim());
        if (isConfirmation) {
          try {
            const db = (await import("../db/index.js")).default;
            const history = await db.getThreadMessages(options.threadId);
            const lastMsg = history[history.length - 1];
            if (lastMsg && lastMsg.role === "assistant" && (lastMsg.strategy === "clarification" || lastMsg.metadata?.selectedPath === "clarification")) {
              const originalUserMsg = history[history.length - 2];
              if (originalUserMsg && originalUserMsg.role === "user") {
                queryToRun = originalUserMsg.content;
                bypassConfidenceCheck = true;
                const savedPlan = originalUserMsg.metadata?.routingPlan;
                if (savedPlan && Array.isArray(savedPlan.domains)) {
                  routingPlan = savedPlan;
                }
                // Update Langfuse root trace name and metadata for rehydration clarity
                if (trace && typeof trace.update === "function") {
                  try {
                    trace.update({
                      name: `Chat Request: "${userQuery}" -> [Resolved: "${(queryToRun || '').slice(0, 40)}"]`,
                      metadata: {
                        rehydratedFromHistory: true,
                        resolvedQuery: queryToRun,
                        clarificationStrategy: true,
                      },
                    });
                  } catch (_) { recordHandledError('services.agentService.processQuery', _); }
                }
              }
            }
          } catch (dbError) {
            warn({ module: "agentService", action: "checkConfirmationHistory", err: dbError }, "Failed to check confirmation history");
          }
        }
      }

      this.runtimeMetrics.enforcedQueries += 1;
      this.runtimeMetrics.routerQueries += 1;
      
      if (resumed?.unknownName) routingPlan = options.pendingRequest.routingPlan;
      // The file attached earlier in this chat, when this message brings no file of its own.
      const threadFile = toArray(options.attachments).length === 0 ? options.threadAttachment : null;
      if (!routingPlan && threadAttachmentUse(queryToRun, null, threadFile) === "use") {
        routingPlan = attachmentPlan(threadFile.filename, "Overview question about the file attached in this chat");
      }
      if (!routingPlan) {
        routingPlan = await this.routeQueryPlan(queryToRun, runtime.mode, options);
      }
      const lowConfidence = !bypassConfidenceCheck && routingPlan.confidence < (routerRuntime.lowConfidenceThreshold ?? 0.45);
      const fileUse = resumed || result || bypassConfidenceCheck ? null : threadAttachmentUse(queryToRun, routingPlan, threadFile, lowConfidence);
      if (fileUse === "use") {
        routingPlan = attachmentPlan(threadFile.filename, "Follow-up about the file attached in this chat");
      }
      decision.routingPlan = routingPlan;
      if (!result && !fileUse && !resumed) {
        const unsure = lowConfidence || toArray(options.pendingRequest?.missing).includes("document");
        result = await this.answerFromLibraryDocument(queryToRun, routingPlan, unsure, decision, options);
      }

      if (result) {
        // Already answered from one document, or asked which one is meant.
      } else if (resumed?.unknownName) {
        // The reply named someone the database does not have: ask again and keep the question open.
        decision.selectedPath = "clarification";
        decision.needsClarification = true;
        decision.pendingRequest = options.pendingRequest;
        result = { answer: await whichEngineerQuestion(resumed.unknownName), sources: [] };
      } else if (lowConfidence && fileUse !== "use") {
        result = await this.answerFromDocuments(queryToRun, routingPlan, decision, options);
        if (!result) {
          this.runtimeMetrics.lowConfidenceClarifications += 1;
          decision.selectedPath = "clarification";
          decision.needsClarification = true;
          result = this.buildClarificationResult(queryToRun, routingPlan, fileUse === "ask" ? threadFile.filename : null);
          // "Yes" re-runs the question with the plan saved here.
          if (fileUse === "ask") decision.routingPlan = attachmentPlan(threadFile.filename, "Confirmed question about the file attached in this chat");
        }
      } else {
        result = await this.runEnforcedPolicy(queryToRun, routingPlan, decision, options);
      }
    }

    // One final answer for tool-backed paths, written by the summary agent from the tools'
    // drafts and data (falls back to the draft; see agent/summaryAgent.js).
    const finalAnswer = await composeFinalAnswer({
      query: decision.request || queryToRun, // a follow-up as it was understood
      draft: result.answer || "",
      evidence: result.evidence || [],
      decision,
      threadContext: threadContextFor("compose", options.messages, queryToRun),
    });
    const emResponse = { answer: finalAnswer || "No response generated." };
    const executionTime = Date.now() - startTime;
    const successGates = this.computeSuccessGates(routerRuntime.successGates || {});

    // Finalize Langfuse root trace output (tracedRequest flushes it)
    if (trace && typeof trace.update === "function") {
      try {
        trace.update({
          output: emResponse.answer,
          metadata: {
            executionTime,
            decision,
          },
        });
      } catch (_err) { recordHandledError('services.agentService.processQuery', _err); }
    }

    // Finalize Arize Phoenix OpenInference root span
    if (options.otelSpan && typeof options.otelSpan.end === "function") {
      try {
        if (emResponse?.answer) {
          options.otelSpan.setAttribute("output.value", String(emResponse.answer));
        }
        options.otelSpan.setAttribute("metadata", JSON.stringify({
          executionTime,
          decision,
        }));
        options.otelSpan.end();
      } catch (_err) { recordHandledError('services.agentService.processQuery', _err); }
    }

    info("Agent query execution completed", {
      threadId: options.threadId || null,
      executionTimeMs: executionTime,
      ragHit: !!decision.ragHit,
      selectedPath: decision.selectedPath,
      toolsUsedCount: Array.isArray(decision.toolsUsed) ? decision.toolsUsed.length : 0,
    });

    return {
      threadId: options.threadId || null,
      answer: emResponse.answer,
      sources: result.sources || [],
      meta: {
        executionTime,
        decision: {
          ...decision,
          successGates,
        },
      },
    };
  }

  async runRagOnlyPath(query, ragMode, decision, options = {}) {
    const ragResult = await this.tryRag(standaloneSearchQuery(query, options.messages), ragMode);
    const ragHit = Array.isArray(ragResult?.sources) && ragResult.sources.length > 0;
    decision.ragHit = ragHit;
    if (ragHit) {
      decision.selectedPath = "rag+llm";
      return this.verifiedRagResult(query, ragResult, decision);
    }
    decision.selectedPath = "llm-only";
    decision.reasons.push("rag_only_mode_no_hits");
    return this.runLlmExecutor(query);
  }

  /**
   * Questions the uploaded documents may answer although the plan does not say so: no domain at
   * all (the model would answer from memory), or a question about our procedures. Not requests to
   * audit something against a procedure: those need the SOP tool.
   */
  mayBeInDocuments(query, routingPlan, options) {
    if (!this.ragEnabled || options.includeRag === false) return false;
    if (["ATTACHMENT_DIRECT", "CONTEXTUAL_SYNTHESIS"].includes(routingPlan?.intent_type)) return false;
    const domains = toArray(routingPlan?.domains);
    if (domains.length === 0) return true;
    return domains.every((d) => d === "sop") && !/\b(audit|check|verify|validate|comply|complies|compliance|compliant|draft|generate)\b/i.test(query);
  }

  /** An answer from closely related uploaded passages, or null. */
  async answerFromDocuments(query, routingPlan, decision, options) {
    if (!this.mayBeInDocuments(query, routingPlan, options)) return null;
    const found = await this.tryRag(standaloneSearchQuery(query, options.messages), "baseline", { ...options, minSimilarity: RELATED_PASSAGE_SIMILARITY });
    if (!found.sources?.length) return null;
    decision.ragHit = true;
    decision.selectedPath = "rag+llm";
    decision.reasons.push("answered_from_documents");
    return this.verifiedRagResult(query, found, decision);
  }

  /** Answer with the file attached earlier in this chat in the prompt. */
  async answerFromThreadAttachment(query, decision, options) {
    const { filename, content } = options.threadAttachment;
    const direct = await this.runLlmExecutor(query, { ...options, attachments: [{ filename, content }], attachmentFromEarlierTurn: true });
    decision.reasons.push("answered_from_thread_attachment");
    this.recordEmptyAnswer(direct, decision);
    return direct;
  }

  /** Why the model returned no text, saved with the message: the logs are gone after a rebuild. */
  recordEmptyAnswer(direct, decision) {
    if (!direct.emptyAnswer) return;
    decision.reasons.push("empty_llm_answer");
    decision.emptyAnswer = direct.emptyAnswer;
  }

  /**
   * An overview question that names no subject ("five main pointers") cannot be matched by meaning.
   * Answer it from the library's only document, or ask which one is meant. Null when it does not apply.
   */
  async answerFromLibraryDocument(query, routingPlan, lowConfidence, decision, options) {
    if (!this.ragEnabled || options.includeRag === false || !isOverviewQuestion(query)) return null;
    const domains = toArray(routingPlan?.domains);
    if (domains.some((d) => d !== "rag") || ["ATTACHMENT_DIRECT", "CONTEXTUAL_SYNTHESIS", "DIRECT_LLM"].includes(routingPlan?.intent_type)) return null;
    if (domains.length === 0 && !lowConfidence && !mentionsDocument(query)) return null;
    const documents = await this.libraryDocuments();
    if (documents.length === 0) return null;
    if (documents.length === 1) return this.answerFromNamedDocument(query, documents[0].filename, decision, options);
    decision.selectedPath = "clarification";
    decision.needsClarification = true;
    decision.pendingRequest = { query, routingPlan, missing: ["document"] };
    const shown = documents.slice(0, 10).map((d) => `- ${d.filename}`).join("\n");
    const more = documents.length > 10 ? `\n- and ${documents.length - 10} more in **Admin → Documents**` : "";
    return { answer: `Which document do you mean? Reply with its name.\n\n${shown}${more}`, sources: [] };
  }

  /** The reply to "which document do you mean?": answers the original question from it, or null. */
  async resumePendingDocument(reply, decision, options) {
    const pending = options.pendingRequest;
    if (!pending?.query || !toArray(pending.missing).includes("document") || !this.ragEnabled) return null;
    const named = documentsNamedBy(reply, await this.libraryDocuments());
    if (named.length !== 1) return null;
    decision.reasons.push("resumed_pending_request");
    return this.answerFromNamedDocument(pending.query, named[0].filename, decision, options);
  }

  async libraryDocuments() {
    const documents = await ragService.listDocuments().catch(swallow("services.agentService.libraryDocuments", []));
    return toArray(documents).filter((d) => d?.filename);
  }

  async answerFromNamedDocument(query, filename, decision, options) {
    const found = await this.tryRag(`${query} (about the document "${filename}")`, "baseline", { ...options, metadataFilter: { filename } });
    if (!found.sources?.length) return null;
    decision.ragHit = true;
    decision.selectedPath = "rag+llm";
    decision.reasons.push("answered_from_named_document");
    return this.verifiedRagResult(query, found, decision);
  }

  async runEnforcedPolicy(query, routingPlan, decision, options = {}) {
    const fromDocuments = await this.answerFromDocuments(query, routingPlan, decision, options);
    if (fromDocuments) return fromDocuments;

    if (routingPlan?.intent_type === "DIRECT_LLM" || routingPlan?.intent_type === "ATTACHMENT_DIRECT" || routingPlan?.intent_type === "CONTEXTUAL_SYNTHESIS" || (Array.isArray(routingPlan?.domains) && routingPlan.domains.length === 0 && !routingPlan.must_use_tools && !routingPlan.allow_rag)) {
      decision.selectedPath = routingPlan?.intent_type === "CONTEXTUAL_SYNTHESIS" ? "contextual-synthesis" : "direct-llm-fastpath";
      info({ module: "agentService", action: "fastPathExecution", selectedPath: decision.selectedPath, querySnippet: query.slice(0, 40) }, `Fast-path execution (${decision.selectedPath}) for query`);
      const useThreadFile = routingPlan?.intent_type === "ATTACHMENT_DIRECT" && toArray(options.attachments).length === 0 && options.threadAttachment;
      if (useThreadFile) return this.answerFromThreadAttachment(query, decision, options);
      const direct = await this.runLlmExecutor(query, options);
      this.recordEmptyAnswer(direct, decision);
      return direct;
    }

    // Integrations this plan needs live data from. Their connect prompts go back with the answer
    // (decision.authRequired). The tools are skipped only when no planned domain can run: a domain
    // can run when it needs no integration or at least one of its integrations is usable.
    const plannedDomains = toArray(routingPlan?.domains);
    const neededIntegrations = requiredIntegrations(plannedDomains);
    if (neededIntegrations.length > 0 && options.checkIntegrationAuth !== false) {
      const authRequired = await checkIntegrationAccess(neededIntegrations);
      if (authRequired.length > 0) decision.authRequired = authRequired;
      const blocked = authRequired.filter((r) => r.blocking);
      const blockedSet = new Set(blocked.map((b) => b.provider));
      const anyDomainRuns = plannedDomains.some((d) => {
        const own = requiredIntegrations([d]);
        return own.length === 0 || own.some((i) => !blockedSet.has(i));
      });
      if (blocked.length > 0 && !anyDomainRuns) {
        decision.selectedPath = "auth-required";
        decision.reasons.push(`auth_required:${blocked.map((b) => b.provider).join(",")}`);
        return { answer: describeBlockedIntegrations(blocked), sources: [] };
      }
    }

    const requiresWorkspaceDomains = this.requiresWorkspaceDomains(routingPlan);
    const forceToolUse = routingPlan.must_use_tools || requiresWorkspaceDomains;
    const qLower = String(query || "").toLowerCase();
    const isDocQuery = ["rubric", "pdf", "doc", "document", "uploaded", "file", "what is in", "sop", "guide", "pointer", "summary", "policy"].some((kw) => qLower.includes(kw));
    
    // Strict Domain Exclusivity: If structured workspace domains exist, disallow RAG unless explicitly requested as 'rag' or 'sop'
    const hasStructuredWorkspaceDomain = toArray(routingPlan?.domains).some((d) => d !== "rag" && d !== "sop");
    const allowRag = !hasStructuredWorkspaceDomain && (routingPlan.allow_rag !== false || routingPlan.domains.includes("rag") || isDocQuery) && this.ragEnabled && options.includeRag !== false;
    let ragResult = { answer: "", sources: [] };

    if (!allowRag) {
      decision.reasons.push("rag_disallowed_by_router");
    }

    if (forceToolUse) {
      this.runtimeMetrics.toolGroundedRequired += 1;
    }

    // Tier 2 / 3: Dedicated RAG Document Retrieval Path
    const isPureRagIntent = (routingPlan?.domains?.length === 1 && routingPlan.domains[0] === "rag") ||
      (toArray(routingPlan?.domains).length === 0 && allowRag && isDocQuery);

    if (isPureRagIntent) {
      if (this.ragEnabled) {
        // With a file in this chat as the alternative, only closely related library passages count.
        const chatFile = asksDocumentLibrary(query) ? null : options.threadAttachment;
        ragResult = chatFile
          ? await this.tryRag(standaloneSearchQuery(query, options.messages), "baseline", { ...options, minSimilarity: RELATED_PASSAGE_SIMILARITY })
          : await this.tryRag(standaloneSearchQuery(query, options.messages), decision.ragMode, options);
        decision.ragHit = Array.isArray(ragResult?.sources) && ragResult.sources.length > 0;
        if (decision.ragHit) {
          decision.selectedPath = "rag+llm";
          info({ module: "agentService", action: "ragHit", sourceCount: ragResult.sources.length }, `RAG hit: returning ${ragResult.sources.length} document source(s)`);
          return this.verifiedRagResult(query, ragResult, decision);
        }
        if (chatFile && !ragResult?.error) {
          decision.selectedPath = "direct-llm-fastpath";
          decision.routingPlan = attachmentPlan(chatFile.filename, "Nothing related in the document library; used the file attached in this chat");
          return this.answerFromThreadAttachment(query, decision, options);
        }
      }
      if (ragResult?.error || !this.ragEnabled) {
        decision.selectedPath = "rag-unavailable";
        decision.reasons.push(`rag_unavailable:${ragResult?.error || "not_ready"}`);
        return {
          answer: `### 📄 Knowledge Base Search\n\n> **Status**: Document search is unavailable right now (${ragResult?.error || "RAG service not ready"}), so I could not check your documents. This is not the same as "no matching documents".\n\nCheck **Admin → Overview** to see which service is down, then ask again.`,
          sources: [],
        };
      }
      decision.selectedPath = "rag-zero-hit-guidance";
      return {
        answer: `### 📄 Knowledge Base Search\n\n> **Status**: No matching document chunks found for: *"${query}"*\n\nIf the answer should be there, check that the document is listed in **Admin → Documents**, or add it there (PDF, Word, Markdown, text, CSV or an image).`,
        sources: [],
      };
    }

    // Tier 4 & 5: High-Performance Direct Domain Execution & Parallel Fan-Out/Fan-In
    const selectedDomains = toArray(routingPlan?.domains).filter((d) => d !== "rag");
    if (selectedDomains.length > 0) {
      // The pipeline's answer is final (it lists failed sources or abstains); no LLM retry.
      const pipelineResult = await this.runRequiredDomainRecovery(query, routingPlan, decision, options);
      if (pipelineResult) return pipelineResult;
    }

    // Integration-only plans (jira / github / notion / calendar / slack with no capability
    // domain) still need an LLM to choose MCP tool arguments: each system's own agent is asked
    // directly. Only a plan that names no system goes through the supervisor.
    if (decision.mcpReady && forceToolUse) {
      const threadContext = threadContextFor("supervisor", options.messages, query);
      const readsSeveral = selectedDomains.length > 1;
      const runOptions = {
        ...options,
        // Context only, never the thread's messages.
        history: threadContext ? [{ role: "system", content: threadContext }] : [],
        messages: [],
        threadId: options.threadId,
        routingPlan,
        maxIterations: 25,
      };
      const runAgents = (request) => (selectedDomains.length > 0
        ? readIntegrations(selectedDomains, request, runOptions)
        : executeAgentQuery(request, runOptions));
      const askUser = (answer) => {
        decision.selectedPath = "clarification";
        decision.needsClarification = true;
        return { answer, sources: [] };
      };
      const readNothing = (result) => !toArray(result.toolsUsed).some((t) => String(t).endsWith("_read"));

      let supervisorResult = await runAgents(query);
      if (readNothing(supervisorResult) && toArray(supervisorResult.asks).length === 0) {
        // The agent did not know what to read: work out what the user means, or ask.
        const understood = await understandRequest(query, threadContext);
        if (understood?.clear) {
          decision.request = understood.request;
          supervisorResult = await runAgents(understood.request);
        }
        if (understood && readNothing(supervisorResult) && toArray(supervisorResult.asks).length === 0) return askUser(understood.question);
      }
      decision.toolsUsed = toArray(supervisorResult.toolsUsed);
      const asks = [...new Set(toArray(supervisorResult.asks))];
      // Nothing was read because the request left something open: ask, do not report a failure.
      if (asks.length > 0 && readNothing(supervisorResult)) return askUser(asks.join("\n\n"));

      // Of several systems, one that could not be read is named in the answer; the others still count.
      const readPlan = readsSeveral ? { ...routingPlan, domains: selectedDomains.filter((d) => decision.toolsUsed.includes(`${d}_read`)) } : routingPlan;
      const policy = this.validatePolicy(readPlan, decision.toolsUsed, forceToolUse);
      decision.policy = policy;
      if (policy.violations.length === 0) {
        this.runtimeMetrics.toolGroundedMet += 1;
        decision.selectedPath = "integration-supervisor";
        this.updateUnwantedRagMetric(routingPlan, policy.invokedDomains);
        return {
          answer: applyFigureCheck("integration", supervisorResult.response || "No response generated.", toArray(supervisorResult.toolOutputs), decision, { query }),
          sources: [],
          evidence: toArray(supervisorResult.toolOutputs),
        };
      }

      decision.reasons.push("policy_violations_detected");
      decision.reasons.push(...policy.violations.map((v) => `policy:${v}`));
    } else if (forceToolUse && !decision.mcpReady) {
      decision.reasons.push("mcp_required_but_unavailable");
    }

    // Step 2: Only probe RAG if allowed and workspace domains did not handle the query
    if (allowRag) {
      ragResult = await this.tryRag(standaloneSearchQuery(query, options.messages), decision.ragMode, options);
      decision.ragHit = Array.isArray(ragResult?.sources) && ragResult.sources.length > 0;
      if (decision.ragHit) {
        decision.selectedPath = "rag+llm";
        info({ module: "agentService", action: "ragHit", sourceCount: ragResult.sources.length }, `RAG hit: returning ${ragResult.sources.length} document source(s)`);
        return this.verifiedRagResult(query, ragResult, decision);
      }
    }

    if (forceToolUse) {
      decision.selectedPath = "tooling-required-fallback";
      return {
        answer:
          "I could not gather tool-backed workspace evidence for this request. Confirm connections for the requested systems and retry.",
        sources: [],
      };
    }

    decision.selectedPath = "llm-only";
    return this.runLlmExecutor(query);
  }

  /**
   * Capability domains (dora, delivery, people, sbi, sprint, retro, roadmap, okr, sop, critic)
   * run through the deterministic capability pipeline. Returns null when the plan has none.
   */
  async runRequiredDomainRecovery(query, routingPlan, decision, options = {}) {
    const domains = toArray(routingPlan?.domains);
    const needsEngineer = domains.includes("people") || domains.includes("sbi");
    const engineerInput = needsEngineer ? await this.resolveEngineerInput(query, options) : {};
    if (engineerInput.ambiguous) {
      // Ask rather than guess which person the owner means.
      decision.selectedPath = "clarification";
      decision.needsClarification = true;
      decision.reasons.push(`ambiguous_engineer:${engineerInput.ambiguous.length}`);
      const names = engineerInput.ambiguous.map((c) => `**${c.name}**`).join(', ');
      decision.pendingRequest = pendingEngineerRequest(query, routingPlan);
      return { answer: `More than one person on your roster matches this question: ${names}. Which one do you mean? Reply with the full name.`, sources: [] };
    }
    if (engineerInput.fromThread) decision.reasons.push("engineer_from_thread");
    const ctx = {
      engineerInput: engineerInput.engineer_id ? { engineer_id: engineerInput.engineer_id } : {},
      previousAnswer: options.previousAnswer || null,
      team: needsEngineer && !engineerInput.engineer_id ? await this.teamFor(query, options) : null,
    };
    if (ctx.team) decision.reasons.push(`engineer_defaulted_to_team:${ctx.team.people.length}`);
    const result = await runCapabilityPipeline(query, routingPlan, decision, ctx);
    if (!result) return null;
    if ((result.runs || []).some((r) => r?.data?.status === "NEEDS_ENGINEER")) {
      decision.pendingRequest = pendingEngineerRequest(query, routingPlan);
    }
    // The engineer a tool found on the roster (it returned their id and name), for thread state.
    const member = (result.runs || []).map((r) => r?.data).find((d) => d?.engineer_id && d?.displayName);
    if (member) decision.focusEngineer = { id: String(member.engineer_id), name: String(member.displayName) };
    decision.policy = this.validatePolicy(routingPlan, decision.toolsUsed, true);
    if (result.verification.grounded && decision.policy.violations.length === 0) {
      this.runtimeMetrics.toolGroundedMet += 1;
    }
    const evidence = (result.runs || [])
      .filter((r) => r.status === 'SUCCESS')
      .map((r) => ({ domain: r.domain, tool: r.toolName, data: r.data, provenance: r.provenance }));
    return { answer: result.answer, sources: [], evidence };
  }

  /**
   * When the previous answer was waiting for an engineer (`options.pendingRequest`, saved in that
   * answer's metadata) and this short turn names one by @handle or a unique roster match, returns
   * the original question, its plan and the engineer. A reply that looks like a name the roster does
   * not have returns `unknownName`. Otherwise null: the turn is a new question.
   */
  async resumePendingRequest(userQuery, options = {}) {
    const pending = options.pendingRequest;
    if (!pending?.query || !toArray(pending.missing).includes("engineer") || !Array.isArray(pending.routingPlan?.domains)) {
      return null;
    }
    const words = String(userQuery || "").trim().split(/\s+/).filter(Boolean);
    if (words.length === 0 || words.length > PENDING_REPLY_MAX_WORDS) return null;
    let engineer = options.entities?.engineer || null;
    if (!engineer) {
      const candidates = await identityService.findMemberCandidates(String(userQuery))
        .catch(swallow("services.agentService.resumePendingRequest", []));
      if (candidates.length === 1) engineer = candidates[0].displayName;
      // Several people fit the reply: the original question asks which of them is meant.
      else if (candidates.length > 1 && words.length <= 2) engineer = String(userQuery).trim();
    }
    if (engineer) return { query: pending.query, routingPlan: pending.routingPlan, engineer };
    const reply = String(userQuery).trim().replace(/[.!?]+$/, "");
    const looksLikeName = words.length <= 2 && /^[\p{L}][\p{L}'._ -]+$/u.test(reply) && !NOT_A_NAME_RE.test(reply)
      && this.getFallbackRoutingPlan("pending_reply", reply).domains.every((d) => d === "rag");
    return looksLikeName ? { unknownName: reply } : null;
  }

  /**
   * Resolve the engineer a query is about: named in the query, else the person this thread is already
   * about. Someone described by role or not on the roster is never replaced by another person.
   */
  async resolveEngineerInput(query, options = {}) {
    const rawEntity = options?.entities?.engineer || options?.entities?.person || null;
    // "me" is never looked up on the roster as a name (it would substring-match "James").
    const entity = rawEntity && !isSelfReference(String(rawEntity)) ? rawEntity : null;
    try {
      if (!entity && isRoleReference(query) && (await identityService.findMemberCandidates(String(query))).length === 0) return {};
      if (isSelfReference(query)) {
        // "me" / "my" is the signed-in owner. When no one else is named and no one is signed in (or the
        // owner has no roster profile), return no engineer so the tool asks who is meant; never a default person.
        const owner = options?.signedInUser ? await identityService.getOwnerMember() : null;
        const named = await identityService.findMemberCandidates(String(entity || query || ''));
        if (named.every((c) => c.id === owner?.id)) return owner?.id ? { engineer_id: owner.id } : {};
      }
      const exact = entity ? await identityService.resolveMember(entity) : null;
      if (exact?.id) return { engineer_id: exact.id };
      const candidates = await identityService.findMemberCandidates(String(entity || query || ''));
      if (candidates.length === 1) return { engineer_id: candidates[0].id };
      if (candidates.length > 1) return { ambiguous: candidates.map((c) => ({ id: c.id, name: c.displayName })) };
      const unknown = entity ? null : personNamedIn(query);
      if (unknown) return /^[A-Z]/.test(unknown) ? { engineer_id: unknown } : {};
      const inFocus = entity ? null : options?.contextMatrix?.engineer?.id;
      const member = inFocus ? (await identityService.getAllMembers()).find((m) => m.id === inFocus) : null;
      if (member) return { engineer_id: member.id, fromThread: true };
    } catch (err) {
      warn({ module: 'agentService', action: 'resolveEngineer', err: err?.message }, 'Engineer resolution failed');
    }
    return entity ? { engineer_id: String(entity) } : {};
  }

  /**
   * The roster to answer for when the question names no one. Null when it seems to mean one person (a
   * name the roster does not have, "him", or "me" with no owner profile) or the roster is empty: the tool then asks.
   */
  async teamFor(query, options = {}) {
    const entity = options?.entities?.engineer || options?.entities?.person || null;
    const role = roleReference(query);
    if (entity || pointsAtOnePerson(query) || (isSelfReference(query) && !role)) return null;
    return buildTeam(await identityService.getAllMembers(), role);
  }

  async routeQueryPlan(query, runtimeMode, options = {}) {
    if (runtimeMode === "rag_only") {
      return {
        domains: ["rag"],
        must_use_tools: false,
        allow_rag: true,
        confidence: 1,
        reasoning_summary: "Runtime mode enforces RAG-only routing.",
      };
    }

    try {
      const routerChain = getRouterChain();
      const callbacks = getTracerCallbacks(options);
      const rawPlan = await routerChain.invoke({ query, options }, { callbacks });
      return this.normalizeRoutingPlan(rawPlan);
    } catch (error) {
      warn({ module: "agentService", action: "routerFallback", err: error }, "LLM router failed, using passthrough fallback");
      return this.getFallbackRoutingPlan("router_failed", query, options);
    }
  }

  normalizeRoutingPlan(rawPlan) {
    const isContextualSynthesis = rawPlan?.intent_type === "CONTEXTUAL_SYNTHESIS";
    const inputDomains = isContextualSynthesis ? [] : toArray(rawPlan?.domains);
    const domains = Array.from(new Set(inputDomains.filter((domain) => VALID_DOMAINS.has(domain))));
    const confidence = Number(rawPlan?.confidence);
    const normalizedConfidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.2;
    const hasWorkspaceDomains = !isContextualSynthesis && domains.some((domain) => domain !== "rag");

    return {
      intent_type: rawPlan?.intent_type || null,
      domains,
      must_use_tools: hasWorkspaceDomains ? true : (isContextualSynthesis ? false : !!rawPlan?.must_use_tools),
      allow_rag: isContextualSynthesis ? false : !!rawPlan?.allow_rag,
      confidence: normalizedConfidence,
      reasoning_summary: String(rawPlan?.reasoning_summary || "LLM router plan.").slice(0, 300),
      // Where the plan came from: llm | fast_path | rule_fallback (and why), for observability.
      plan_source: rawPlan?.plan_source || null,
      ...(rawPlan?.plan_fallback_reason ? { plan_fallback_reason: rawPlan.plan_fallback_reason } : {}),
    };
  }

  getFallbackRoutingPlan(reason, query = "", options = {}) {
    const q = String(query).toLowerCase();
    const attachments = Array.isArray(options?.attachments) ? options.attachments : [];
    if (attachments.length > 0 || q.includes("[attachment:") || q.includes("[image attachment:") || q.includes("# document executive context:")) {
      return {
        intent_type: "ATTACHMENT_DIRECT",
        domains: [],
        must_use_tools: false,
        allow_rag: false,
        confidence: 1.0,
        reasoning_summary: "Attachment fallback: Direct document context present in prompt.",
      };
    }
    const domains = [];
    if (hasKeyword(q, "dora") || q.includes("lead time") || hasKeyword(q, "mttr") || q.includes("deployment frequency")) {
      domains.push("dora");
    }
    if (hasKeyword(q, "delivery") || hasKeyword(q, "wip") || hasKeyword(q, "throughput") || q.includes("cycle time") || hasKeyword(q, "github") || hasKeyword(q, "pr") || hasKeyword(q, "issue") || hasKeyword(q, "jira")) {
      domains.push("delivery");
    }
    if (hasKeyword(q, "sbi") || hasKeyword(q, "feedback") || hasKeyword(q, "coaching")) {
      domains.push("sbi");
    }
    if (hasKeyword(q, "people") || hasKeyword(q, "1-on-1") || hasKeyword(q, "career") || hasKeyword(q, "burnout") || hasKeyword(q, "calendar")) {
      domains.push("people");
    }
    if (hasKeyword(q, "sprint") || hasKeyword(q, "velocity") || hasKeyword(q, "capacity")) {
      domains.push("sprint");
    }
    if (hasKeyword(q, "retro") || hasKeyword(q, "retrospective")) {
      domains.push("retro");
    }
    if (hasKeyword(q, "sop") || hasKeyword(q, "compliance") || hasKeyword(q, "adr")) {
      domains.push("sop");
    }
    if (hasKeyword(q, "roadmap") || hasKeyword(q, "milestone") || hasKeyword(q, "drift")) {
      domains.push("roadmap");
    }
    if (hasKeyword(q, "okr") || hasKeyword(q, "kpi") || hasKeyword(q, "notion")) {
      domains.push("okr");
    }
    if (hasKeyword(q, "critic") || hasKeyword(q, "audit")) {
      domains.push("critic");
    }
    
    const isDocQuery = hasKeyword(q, "pdf") || hasKeyword(q, "doc") || hasKeyword(q, "file") || hasKeyword(q, "guide") || hasKeyword(q, "rubric") || hasKeyword(q, "sop") || hasKeyword(q, "pointer") || hasKeyword(q, "summary");
    if (domains.length === 0 || isDocQuery) {
      domains.push("rag");
    }

    const hasWorkspaceDomains = domains.some((d) => d !== "rag" && d !== "sop");
    const allowRag = !hasWorkspaceDomains && (domains.includes("rag") || isDocQuery);

    return {
      domains,
      must_use_tools: hasWorkspaceDomains,
      allow_rag: allowRag,
      confidence: 0.9,
      reasoning_summary: `Fallback routing plan: ${reason}.`,
      _routerFailed: true,
    };
  }

  requiresWorkspaceDomains(plan) {
    return toArray(plan?.domains).some((domain) => domain !== "rag" && domain !== "sop");
  }

  hasMeaningfulToolCalls(toolsUsed) {
    const arr = toArray(toolsUsed);
    if (arr.length === 0) return false;
    return arr.some((toolName) =>
      typeof toolName === "string" &&
      (toolName === RAG_TOOL_NAME ||
        Object.entries(this.domainToolNames).some(([domain, names]) =>
          domain !== "rag" && !toolName.startsWith(TRANSFER_TOOL_PREFIX) && names.has(toolName),
        )),
    );
  }

  mapInvokedDomains(toolsUsed = []) {
    this.refreshDomainToolMap();
    const invoked = new Set();
    for (const toolName of toArray(toolsUsed)) {
      if (typeof toolName !== "string") {
        continue;
      }
      if (toolName.startsWith(TRANSFER_TOOL_PREFIX)) {
        const domain = toolName.replace(/^transfer_to_|^transfer_/, "").replace(/_agent$/, "");
        if (VALID_DOMAINS.has(domain)) {
          invoked.add(domain);
        }
        continue;
      }
      if (toolName === RAG_TOOL_NAME) {
        invoked.add("rag");
        continue;
      }
      let mapped = false;
      for (const [domain, names] of Object.entries(this.domainToolNames)) {
        if (domain === "rag") continue;
        if (names.has(toolName)) {
          invoked.add(domain);
          mapped = true;
        }
      }
      if (!mapped) {
        for (const domain of Object.keys(this.domainToolNames)) {
          if (domain === "rag") continue;
          if (toolName.includes(domain)) {
            invoked.add(domain);
          }
        }
      }
    }
    return invoked;
  }

  domainHasTools(domain) {
    if (!this.domainToolNames[domain]) return false;
    return this.domainToolNames[domain].size > 0;
  }

  hasExecutedDomainTool(domain, toolsUsed) {
    const names = this.domainToolNames[domain];
    if (!names) return false;
    return toArray(toolsUsed).some(
      (toolName) => typeof toolName === "string" && (names.has(toolName) || toolName.includes(domain)),
    );
  }

  validatePolicy(routingPlan, toolsUsed, forceToolUse) {
    const invokedDomains = this.mapInvokedDomains(toolsUsed);
    const selectedDomains = toArray(routingPlan?.domains);
    const selectedWorkspaceDomains = selectedDomains.filter((domain) => domain !== "rag" && domain !== "sop");
    const violations = [];
    const missingDomains = [];
    const unexpectedDomains = [];

    if (forceToolUse && !this.hasMeaningfulToolCalls(toolsUsed)) {
      violations.push("required_tool_call_missing");
    }

    for (const domain of selectedWorkspaceDomains) {
      if (this.domainHasTools(domain) && !this.hasExecutedDomainTool(domain, toolsUsed)) {
        missingDomains.push(domain);
      }
    }

    for (const domain of invokedDomains) {
      if (domain === "rag") {
        if (!routingPlan.allow_rag) {
          violations.push("rag_invoked_when_disallowed");
        }
        continue;
      }
      if (!selectedWorkspaceDomains.includes(domain)) {
        unexpectedDomains.push(domain);
      }
    }

    if (missingDomains.length > 0) {
      violations.push(`missing_selected_domains:${missingDomains.join(",")}`);
    }
    if (unexpectedDomains.length > 0) {
      violations.push(`unexpected_domains:${unexpectedDomains.join(",")}`);
    }

    return {
      violations,
      missingDomains,
      unexpectedDomains,
      invokedDomains: Array.from(invokedDomains),
    };
  }

  buildClarificationResult(query, routingPlan, filename = null) {
    const selected = toArray(routingPlan.domains);
    const domainText = selected.length > 0 ? selected.join(", ") : "workspace systems";
    let answer = "I am not sure what you want me to look at. Which document, person, team or topic do you mean?";
    if (filename) answer = `Is this about **${filename}**? Reply "yes" and I will answer from it, or tell me what you mean.`;
    else if (selected.length > 0) answer = `I am not sure I understood. Do you want me to check ${domainText}? Reply "yes", or tell me what you mean.`;
    return {
      answer,
      sources: [],
      clarification: {
        required: true,
        question:
          `Confirm routing for your request: "${query.slice(0, 160)}"` +
          ` using domains [${domainText}]?`,
      },
    };
  }

  updateUnwantedRagMetric(routingPlan, invokedDomains) {
    const domainArray = toArray(invokedDomains);
    if (!routingPlan?.allow_rag && domainArray.includes("rag")) {
      this.runtimeMetrics.unwantedRagInvocations += 1;
    }
  }

  computeSuccessGates(gateConfig = {}) {
    const routerQueries = this.runtimeMetrics.routerQueries || 1;
    const toolGroundedRequired = this.runtimeMetrics.toolGroundedRequired || 1;
    const unwantedRagRate = this.runtimeMetrics.unwantedRagInvocations / routerQueries;
    const toolGroundedRate = this.runtimeMetrics.toolGroundedMet / toolGroundedRequired;

    return {
      thresholds: {
        domainSelectionAccuracyMin: gateConfig.domainSelectionAccuracyMin ?? 0.9,
        unwantedRagRateMax: gateConfig.unwantedRagRateMax ?? 0.05,
        toolGroundedRateMin: gateConfig.toolGroundedRateMin ?? 0.95,
        emUsefulnessMin: gateConfig.emUsefulnessMin ?? 0.8,
      },
      runtime: {
        unwantedRagRate,
        toolGroundedRate,
        domainSelectionAccuracy: null,
        emUsefulness: null,
      },
      pass: {
        unwantedRagRate: unwantedRagRate <= (gateConfig.unwantedRagRateMax ?? 0.05),
        toolGroundedRate: toolGroundedRate >= (gateConfig.toolGroundedRateMin ?? 0.95),
        domainSelectionAccuracy: null,
        emUsefulness: null,
      },
    };
  }

  refreshDomainToolMap() {
    const jiraTools = toArray(getJiraMCPTools()).map((tool) => tool?.name).filter(Boolean);
    const githubTools = toArray(getGithubMCPTools()).map((tool) => tool?.name).filter(Boolean);
    const notionTools = toArray(getNotionMCPTools()).map((tool) => tool?.name).filter(Boolean);
    const calendarTools = toArray(getGoogleMCPTools()).map((tool) => tool?.name).filter(Boolean);

    this.domainToolNames.dora = new Set(["calculate_dora_metrics", "transfer_to_dora_agent"]);
    this.domainToolNames.delivery = new Set(["analyze_delivery_bottlenecks", "transfer_to_delivery_agent", ...githubTools, ...jiraTools]);
    this.domainToolNames.sbi = new Set(["format_sbi_feedback", "transfer_to_sbi_agent"]);
    this.domainToolNames.people = new Set(["analyze_personnel_growth", "transfer_to_people_agent", ...calendarTools]);
    this.domainToolNames.sprint = new Set(["calculate_sprint_plan", "transfer_to_sprint_agent"]);
    this.domainToolNames.retro = new Set(["generate_sprint_retro", "transfer_to_retro_agent"]);
    this.domainToolNames.roadmap = new Set(["get_roadmap_alignment", "transfer_to_roadmap_agent"]);
    this.domainToolNames.okr = new Set(["evaluate_okr_progress", "transfer_to_okr_agent", ...notionTools]);
    this.domainToolNames.sop = new Set(["query_sop_compliance", "transfer_to_sop_agent"]);
    this.domainToolNames.critic = new Set(["audit_em_report", "transfer_to_critic_agent"]);
    this.domainToolNames.rag = new Set([RAG_TOOL_NAME]);
  }

  getRolloutDecision(seed, routerRuntime = {}) {
    const mode = routerRuntime.rolloutMode || "enforced";
    const percent = Number.isFinite(routerRuntime.rolloutPercent) ? routerRuntime.rolloutPercent : 100;
    if (mode === "off") {
      return { mode: "off", bucket: null, enabled: false };
    }
    const bucket = stableHash(seed) % 100;
    if (bucket >= percent) {
      return { mode: "off", bucket, enabled: false };
    }
    return { mode, bucket, enabled: true };
  }

  async runLlmExecutor(query, options = {}) {
    const { HumanMessage: HM, SystemMessage: SM } = await import("@langchain/core/messages");
    const llm = getChatModel();
    const callbacks = getTracerCallbacks(options);
    
    const systemInstructions = [
      DIRECT_ANSWER_PROMPT,
    ];

    const inputMessages = [];

    const threadContext = threadContextFor("direct", options.messages, query);
    if (threadContext) systemInstructions.push(threadContext);
    // Attachment text sent separately (API clients) goes into the prompt; when the UI already
    // pasted it into the message, it is not added twice.
    const attachmentBlock = buildAttachmentContext(options.attachments, query);
    if (attachmentBlock) {
      systemInstructions.push(options.attachmentFromEarlierTurn
        ? EARLIER_ATTACHMENT_PROMPT
        : "Answer from the attached file content below when the question is about it. If the answer is not in the attachment, say so.");
    }
    inputMessages.push(new HM(attachmentBlock ? `${attachmentBlock}\n\n${query}` : query));

    const finalMessages = [
      new SM(systemInstructions.join("\n\n")),
      ...inputMessages,
    ];

    // Reasoning models can spend the whole reply on <think> blocks and return no answer text
    // (E2E 2026-12-08, long threads). The visible answer is what is left after stripping them.
    const ask = async (messages) => {
      const response = await llm.invoke(messages, { callbacks });
      const raw = typeof response.content === "string" ? response.content : String(response.content || "");
      return { response, raw, answer: raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim() };
    };

    const emptyDetails = ({ response, raw }, messages) => ({
      finishReason: response?.response_metadata?.finish_reason ?? response?.response_metadata?.done_reason ?? null,
      rawChars: raw.length,
      reasoningChars: String(response?.additional_kwargs?.reasoning_content || "").length,
      promptChars: messages.reduce((sum, m) => sum + String(m.content || "").length, 0),
    });
    let reply = await ask(finalMessages);
    const attempts = [];
    if (!reply.answer) {
      attempts.push(emptyDetails(reply, finalMessages));
      warn({
        module: "agentService",
        action: "emptyLlmAnswer",
        ...attempts[0],
        contextChars: threadContext.length,
      }, "Model returned no answer text; retrying once without the conversation history");
      const retryMessages = [new SM(systemInstructions[0]), inputMessages[inputMessages.length - 1]];
      reply = await ask(retryMessages);
      if (!reply.answer) attempts.push(emptyDetails(reply, retryMessages));
    }
    if (!reply.answer) {
      recordHandledError("services.agentService.runLlmExecutor", new Error("EMPTY_LLM_ANSWER: no answer text after one retry without history"));
      return {
        answer: "I could not produce an answer to this question. Please rephrase it or ask it in a new chat.",
        sources: [],
        emptyAnswer: { attempts },
      };
    }
    return { answer: reply.answer, sources: [] };
  }

  async tryRag(query, ragMode, options = {}) {
    try {
      if (ragMode === "advanced") {
        return await ragService.agenticRetrieve(query, options);
      }
      return await ragService.baselineRetrieve(query, options);
    } catch (err) {
      // Not "no documents": the search itself failed. Callers tell the user which.
      const code = classifyError(err).code;
      recordHandledError('services.agentService.tryRag', err);
      return { answer: "", sources: [], error: code };
    }
  }

  /** RAG answer with every figure checked against the retrieved chunks. */
  verifiedRagResult(query, ragResult, decision) {
    const formatted = this.formatRagResult(ragResult);
    formatted.answer = applyFigureCheck("rag", formatted.answer, evidenceTextsFromDocs(formatted.sources), decision, { query });
    return formatted;
  }

  formatRagResult(ragResult) {
    return {
      answer: ragResult?.answer || "No response generated.",
      sources: ragResult?.sources || [],
    };
  }

  async getStatus() {
    const runtimeConfig = getRuntimeConfig();
    const runtimeMode = runtimeConfig.mode;
    const llmStatus = await getLLMStatus().catch(swallow('services.agentService', { initialized: false }));
    const readiness = this.initialized
      ? { ready: true, toolCount: this.tools.length }
      : (runtimeMode === "full"
          ? await checkAgentReadiness().catch(swallow('services.agentService', { ready: false, toolCount: 0 }))
          : { ready: false, toolCount: 0 });
    return {
      ready: this.initialized,
      mcpReady: readiness.ready,
      toolCount: this.tools.length || readiness.toolCount || 0,
      ragEnabled: this.ragEnabled,
      llmReady: !!llmStatus.initialized,
      runtimeMode,
      capabilities: listCapabilities(),
      router: {
        rollout: runtimeConfig.router || {},
        metrics: this.runtimeMetrics,
        successGates: this.computeSuccessGates(runtimeConfig.router?.successGates || {}),
      },
    };
  }

  async getAvailableTools() {
    if (!this.initialized) {
      await this.initialize();
    }
    if (getRuntimeConfig().mode !== "full") {
      return [];
    }
    if (this.tools.length > 0) {
      return this.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
      }));
    }
    const { toolInfo } = await getAgentTools();
    return toolInfo;
  }

  async ensureLlmReadyForQuery() {
    try {
      await ensureLLMReady();
    } catch (error) {
      const message = error?.message || "LLM initialization failed";
      throw new Error(`LLM unavailable: ${message}`);
    }
  }
}

const langGraphAgentService = new LangGraphAgentService();
export default langGraphAgentService;
