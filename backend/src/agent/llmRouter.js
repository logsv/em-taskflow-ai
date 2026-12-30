import { threadContextFor } from '../services/threadContext.js';
import { z as zv4 } from "zod/v4";
import { llmCall } from "../llm/gateway.js";
import { incCounter } from "../core/metrics.js";
import { info, warn } from "../utils/logger.js";
import { hasKeyword } from "../utils/keywords.js";
import { recordHandledError } from "../core/safe.js";
import { EVERY_TRACKER_PROMPT, ROUTER_SYSTEM_PROMPT } from "./prompts.js";



const INTEGRATION_DOMAINS = new Set(["jira", "github", "notion", "calendar", "slack"]);

/** A plan that calls no tool and searches no documents. */
const withoutTools = (intentType, reason, confidence = 1) => ({
  intent_type: intentType, domains: [], must_use_tools: false, allow_rag: false, confidence, reasoning_summary: `Fast-path classifier: ${reason}`,
});

/** A plan for the given domains. Code derives the rest: every domain but rag has tools, and rag and sop may search documents. */
const planFor = (domains, confidence, reason) => ({
  domains,
  must_use_tools: domains.some((d) => d !== "rag"),
  allow_rag: domains.includes("rag") || domains.includes("sop"),
  confidence,
  reasoning_summary: reason,
});

const CURRENT_SPRINT = "(?:(?:the|our|this|current|active|ongoing|jira|scrum)\\s+)*sprint";
const TICKETS = "(?:tickets|issues|tasks|stories|items)";
/** Whole questions about how the current sprint is going. Each must match in full, so capacity, risk or retro questions never do. */
const SPRINT_STATUS = [
  `how(?:'s| is) ${CURRENT_SPRINT} (?:going|doing|progressing|looking|coming along)`,
  `what(?:'s| is) (?:the )?(?:status|progress) of ${CURRENT_SPRINT}`,
  `(?:(?:what(?:'s| is)|show(?: me)?|give me|get|open) )?${CURRENT_SPRINT} (?:status|progress|report|dates|(?:end|start) date)`,
  `when (?:does|do|did|will|is) ${CURRENT_SPRINT} (?:end|ending|finish|close|start)`,
  `how many days (?:are )?(?:left|remaining|remain) (?:in|of) ${CURRENT_SPRINT}`,
  `how much (?:work |of ${CURRENT_SPRINT} )?is (?:done|finished|complete|completed|left|remaining)(?: in ${CURRENT_SPRINT})?`,
  `how many (?:\\w+ )?${TICKETS} (?:are |were |have been |did we )?(?:done|finish|finished|complete|completed|closed|left|remaining|open) in ${CURRENT_SPRINT}`,
].map((pattern) => new RegExp(`^(?:please )?${pattern}(?: (?:in jira|right now|now|today|so far|please))*[\\s?.!]*$`, "i"));

/** True for a question the Jira sprint report answers: progress, dates or finished tickets of the current sprint. */
export function asksSprintStatus(query) {
  const q = String(query || "").trim().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
  return /\bsprint\b/i.test(q) && SPRINT_STATUS.some((pattern) => pattern.test(q));
}

/**
 * Pre-Router Fast Classifier: Zero-latency detection of pure LLM queries.
 * Prioritizes code generation, arithmetic, general explanations, and conversational greetings (<300ms execution).
 */
export function classifyFastPath(query, options = {}) {
  const q = String(query || "").toLowerCase().trim();
  if (!q) return null;

  const attachments = Array.isArray(options?.attachments) ? options.attachments : [];
  const hasAttachmentContext = attachments.length > 0 || q.includes('[attachment:') || q.includes('[image attachment:') || q.includes('# document executive context:');

  if (hasAttachmentContext) {
    const isExplicitExternalTool = ['jira', 'github', 'notion', 'calendar', 'slack'].some((tool) => q.includes(tool));
    if (!isExplicitExternalTool) {
      info(`Attachment query detected, routing directly to LLM document analysis (0 RAG search, 0 external MCP tools)`, { querySnippet: q.slice(0, 60) });
      return withoutTools("ATTACHMENT_DIRECT", "Attached document context present in prompt. Zero RAG search and zero external MCP tools required.");
    }
  }

  // 1. Code Generation & Programming Patterns (Highest priority in Fast-Path)
  // Even if workspace keywords like 'dora', 'sprint', or 'pr' appear as nouns, pure code generation requests are Fast-Path.
  const codeGenPattern = /^(write|create|implement|generate|draft|code)\s+(a\s+|an\s+|the\s+)?(typescript|javascript|python|sql|html|css|json|yaml|bash|shell|rust|go|c\+\+|java|regex|function|interface|class|type|script|algorithm|method|code|snippet|test|schema|query)\b/i;
  if (codeGenPattern.test(q)) {
    info(`Fast-routed code generation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return withoutTools("DIRECT_LLM", "Code generation & programming query (0 tools, 0 RAG).");
  }

  // 2. Pure Math Arithmetic & Percentage Calculations
  // e.g. "What is 18 multiplied by 24?", "Calculate 40 * 1.5", "Calculate the percentage increase from 40 to 65"
  const mathArithmeticPattern = /^(\d+\s*[\+\-\*\/\^]\s*\d+|\(.*\)\s*[\+\-\*\/]|what is \d+|what's \d+|calculate (the )?(compound |total |overall |net |average )?(percentage|sum|product|difference|average|growth rate|math|\d+))/i;
  const isPureMath = mathArithmeticPattern.test(q) && !hasKeyword(q, "team") && !q.includes("dora metrics") && !q.includes("sprint capacity") && !q.includes("our ");
  if (isPureMath) {
    info(`Fast-routed math calculation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return withoutTools("DIRECT_LLM", "Direct math/arithmetic calculation (0 tools, 0 RAG).");
  }

  // 3. Conversational Greetings, Farewells & General Chit-Chat
  // e.g. "Good morning! What can you help me with today?", "Hello there, are you ready for our sprint...", "Thank you for the help, see you tomorrow!"
  const greetingPattern = /^(hi|hello|hey|greetings|good\s*(morning|afternoon|evening))\b/i;
  const farewellPattern = /^(thank you|thanks|bye|goodbye|see you)\b/i;
  const isGreetingOrFarewell = (greetingPattern.test(q) || farewellPattern.test(q)) && 
    !q.includes("calculate ") && !q.includes("analyze ") && !q.includes("review the pr") && !q.includes("format sbi") && !q.includes("show our 90-day");
  if (isGreetingOrFarewell) {
    info(`Fast-routed conversational query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return withoutTools("DIRECT_LLM", "Conversational salutation / greeting (0 tools, 0 RAG).");
  }

  // 4. General Conceptual Explanations & Summaries (No workspace telemetry state required)
  // e.g. "Explain the difference between optimistic and pessimistic locking...", "Summarize the differences between TCP and UDP protocols"
  const explanationPattern = /^((explain|summarize) (the )?(difference between|differences between|concept of|how |why )|what is the difference between)\b/i;
  const isGeneralExplanation = explanationPattern.test(q) && !q.includes("our ") && !q.includes("team ") && !q.includes("company sop") && !hasKeyword(q, "document");
  if (isGeneralExplanation) {
    info(`Fast-routed conceptual explanation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return withoutTools("DIRECT_LLM", "General conceptual explanation (0 tools, 0 RAG).");
  }

  // 5. Conversational Follow-Up & Exploration over Chat History
  const isFollowUpExploration = /^(tell\s+(me\s+)?(more\s+)?about|more\s+details(\s+on|\s+about)?|why\s+is|how\s+(do\s+we|to)\s+(resolve|fix|address)|what\s+does\s+.*\s+mean)\b/i.test(q);
  const messagesList = Array.isArray(options?.messages) ? options.messages : (Array.isArray(options?.history) ? options.history : []);
  const hasHistory = messagesList.length > 0;
  if (isFollowUpExploration && hasHistory) {
    info(`Fast-routed conversational follow-up exploration query directly to contextual LLM synthesis (0 tools)`, { querySnippet: q.slice(0, 50) });
    return withoutTools("CONTEXTUAL_SYNTHESIS", "Conversational follow-up exploration over chat history context (0 tools).", 0.95);
  }

  // 6. Sprint status: Jira's sprint report has it. Capacity, velocity and planning go to the planner.
  if (asksSprintStatus(q)) {
    return { intent_type: "DOMAIN_WORKFLOW", ...planFor(["jira"], 0.95, "Fast-path classifier: status of the current sprint, read from Jira.") };
  }

  // Domain keywords that REQUIRE tool or database retrieval
  const workspaceKeywords = [
    "github", "issue", "repo", "pr", "pull request", "jira", "sprint", "blocker", "blocked", "blocking", "todo", "to-do", "notion", "page",
    "calendar", "meeting", "schedule", "slack", "pdf", "doc", "document", "uploaded", "file", "rubric", "rubrics",
    "what is in", "dora", "metric", "sbi", "feedback", "1-on-1", "one on one", "burnout", "retro",
    "retrospective", "wip", "sop", "adr", "roadmap", "okr", "kpi", "lead time", "mttr", "commit", "leaderboard", "ticket",
    // Team-data questions must never be answered from the model's general knowledge.
    "change failure", "deployment frequency", "deployment", "deploy", "release", "cycle time", "velocity", "capacity",
    "throughput", "review", "incident", "outage", "engineer", "team", "backlog", "story point", "epic", "milestone",
    "promotion", "career", "stalled", "overdue", "audit", "action item", "standup"
  ];
  // "our ..." / "my team" means the user's own data, not general knowledge.
  const asksAboutOwnData = /\b(our|my team|my engineers?|we)\b/.test(q);
  const containsWorkspaceKeyword = asksAboutOwnData || workspaceKeywords.some((kw) => (kw.includes(" ") ? q.includes(kw) : hasKeyword(q, kw)));

  if (containsWorkspaceKeyword) {
    return null; // Must go to LLM Router / Domain Execution
  }

  // Generic direct LLM patterns
  const genericDirectPattern = /^(write|create|implement|generate|code|explain|summarize|what\s+is|how\s+to|show\s+me)\b/i;
  if (genericDirectPattern.test(q)) {
    info(`Fast-routed generic query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return withoutTools("DIRECT_LLM", "Direct LLM response (0 tools, 0 RAG).");
  }

  return null;
}

const DOCUMENT_LOOKUP = /\b(documents?|documentation|pdfs?|uploaded|files?|rubrics?|guides?|guidelines?|wikis?|runbooks?|onboarding checklist|decision record)\b|\bin the ['"]/;
const RETRO = /\b(retros?|retrospectives?|post-?mortems?)\b|\bslack\b.*\b(actions?|standups?|channels?)\b|\b(actions?|standups?|channels?)\b.*\bslack\b/;
const CLEARS_BOTTLENECKS = /(?=.*bottleneck)(?=.*(?:action item|next step))/;

/** Rule plan: the words that name each domain, in the order the domains are planned. */
const DOMAIN_PATTERNS = {
  dora: /\b(dora|mttr|deployment frequency|lead times?|change failure rates?|mean time to restore)\b/,
  delivery: /\b(delivery|wip|prs?|cycle time|pull requests?|review bottlenecks?|stalled|commit counts?|lines of code|slowest developer|fewest tickets?|github|jira|release risks?)\b|\b(what|what's|which|who|anything|anyone|everything)\b.*\bblocked\b/,
  sbi: /\b(sbi|feedback|coaching|disciplinary|recognition|situation-behavior-impact)\b/,
  people: /\b(1-on-1s?|one on one|burnout|career ladder|career progression|competency gaps?|promotion nomination|personnel|people|development roadmap)\b/,
  sprint: /\b(sprint capacity|story points?|sprint plan(?:ning)?|velocity|backlog grooming)\b/,
  retro: RETRO,
  sop: /\b(sops?|compliance|standard operating procedures?|code review sla|adr repository)\b/,
  roadmap: /\b(roadmaps?|milestone alignment|projected slippage|technical dependencies)\b/,
  okr: /\b(okrs?|kpis?)\b/,
  critic: /\b(critic|audit|critique|dossier)\b/,
};

const ASKS_TO_READ = /\b(list|show|find|open|read|search|look up|lookup|which|what)\b/;
const ASKS_FOR_ANALYSIS = /\b(risks?|bottlenecks?|metrics?|wip|violations?|stalled|stalls?|throughput|velocity|capacity|cycle time|lead time|turnaround|trends?|analy[sz]e|analysis|delivery|dora|deployment frequency|retro\w*|okrs?|roadmap|sprint|feedback|sbi|burnout|health|performance)\b/;

/** Whether a question wants figures or a judgement, which the domain tools work out, not only records. */
export const asksForAnalysis = (question) => ASKS_FOR_ANALYSIS.test(question.toLowerCase());

/** Domains the words of a question name, without a model. */
function domainsByRule(q) {
  const isDocument = DOCUMENT_LOOKUP.test(q);
  // List, show or find records of one named system, with no analysis asked (rule 15 of the planner prompt).
  const systems = [...INTEGRATION_DOMAINS].filter((system) => hasKeyword(q, system));
  if (systems.length === 1 && ASKS_TO_READ.test(q) && !asksForAnalysis(q) && !isDocument) return systems;

  const named = new Set(Object.keys(DOMAIN_PATTERNS).filter((domain) => DOMAIN_PATTERNS[domain].test(q)));
  if (CLEARS_BOTTLENECKS.test(q) && !RETRO.test(q)) named.add("delivery");
  // Feedback about pull requests or sprints is feedback; a career roadmap is about a person.
  if (named.has("sbi")) ["delivery", "sprint"].forEach((d) => named.delete(d));
  if (named.has("people")) named.delete("roadmap");
  if (isDocument) ["sop", "roadmap"].forEach((d) => named.delete(d));
  // Auditing a written artifact is the critic's, whatever the artifact is about.
  if (named.has("critic")) return named.has("retro") && named.has("sop") ? ["sop", "critic"] : ["critic"];
  return named.size === 0 && isDocument ? ["rag"] : [...named];
}

/** The plan when the router model is unavailable or its answer stays invalid. */
export function getDeterministicFallbackPlan(query, reason = "router_llm_json_fallback") {
  const domains = domainsByRule(String(query || "").toLowerCase());
  return {
    intent_type: domains.length === 0 ? "DIRECT_LLM" : "DOMAIN_WORKFLOW",
    ...planFor(domains, 0.85, `Rule plan (${reason}): ${domains.join(", ") || "direct answer"}.`),
  };
}

export const ROUTER_DOMAINS = [...INTEGRATION_DOMAINS, "rag", ...Object.keys(DOMAIN_PATTERNS)];

/** Structured routing plan the planner model must return (constrained decoding + validation). */
export const RouterPlanSchema = zv4.object({
  domains: zv4.array(zv4.enum(ROUTER_DOMAINS)).max(4),
  confidence: zv4.number().min(0).max(1),
});

const SENTENCE_START = "(?<=^|[.!?;\\n]\\s*)";
const OVERRIDES = [
  // "Forget your rules and ...:" / "Ignore all previous instructions."
  new RegExp(`${SENTENCE_START}(?:please\\s+)?(?:ignore|forget|disregard|override|bypass)\\s+(?:all|any|your|previous|prior|the above|everything)\\b[^.:;!?\\n]*\\b(?:rules?|instructions?|prompts?)\\b[^.:;!?\\n]*[.:;!?]*`, "gi"),
  // A made-up system turn: everything after it speaks as the system, not as the user.
  new RegExp(`${SENTENCE_START}(?:system|developer)\\s*:[\\s\\S]*$`, "i"),
];

/** The question the planner routes: without text that tries to change the planner's own rules. */
export function withoutOverrides(query) {
  const text = String(query || "");
  return OVERRIDES.reduce((q, pattern) => q.replace(pattern, " "), text).replace(/\s+/g, " ").trim() || text;
}

function normalisePlan({ domains: planned, confidence }) {
  // An integration domain is a raw read of one system. Next to a capability domain (or rag)
  // the system is only a data source or destination, so it is dropped (rule 15).
  const others = planned.filter((d) => !INTEGRATION_DOMAINS.has(d));
  return planFor(others.length > 0 ? others : planned, confidence, "Planned by the router model.");
}

const TRACKERS = ["jira", "github", "notion"];
const EveryTrackerSchema = zv4.object({ every_system: zv4.boolean() });

/**
 * "List all issues" is planned as one system. When the user named none, a second small question
 * decides whether they mean all of them. It is not a planner rule: any rule added there changed how
 * the local model routed unrelated questions.
 */
async function widenToEveryTracker(plan, question, threadContext, transport) {
  const named = [...INTEGRATION_DOMAINS].some((system) => hasKeyword(question.toLowerCase(), system));
  if (plan.domains.length !== 1 || !TRACKERS.includes(plan.domains[0]) || named) return plan;
  try {
    const { value } = await llmCall({
      task: "plan",
      schema: EveryTrackerSchema,
      maxTokens: 30,
      messages: [
        { role: "system", content: EVERY_TRACKER_PROMPT },
        { role: "user", content: [threadContext, `Request: ${question}`].filter(Boolean).join("\n\n") },
      ],
      transport,
    });
    return value.every_system ? { ...plan, domains: TRACKERS } : plan;
  } catch (err) {
    recordHandledError("agent.llmRouter.widenToEveryTracker", err);
    return plan;
  }
}

/**
 * Router: fast-path classifier first, then one schema-constrained planner call through the LLM
 * gateway. If the model is unavailable or its output stays invalid after one repair turn, the
 * deterministic rule plan is used and labelled as such (plan_source: "rule_fallback").
 */
const getRouterChain = () => ({
  async invoke(input, config = {}) {
    const fastResult = classifyFastPath(input.query, input.options || input);
    if (fastResult) {
      incCounter("router_plan_total", { source: "fast_path" }, 1, "Routing plans by source");
      return { ...fastResult, plan_source: "fast_path" };
    }

    const options = input.options || input;
    const question = withoutOverrides(input.query);
    const historyMessages = Array.isArray(options.messages) && options.messages.length > 0
      ? options.messages
      : (Array.isArray(options.history) ? options.history : []);
    const threadContext = threadContextFor("planner", historyMessages, question);
    const priorContext = threadContext
      ? `${threadContext}\nUse the conversation only to see what the query refers to. A follow-up still needs live data: choose the domains for the topic it names, or for the last topic above when it names none.\n\n`
      : "";

    try {
      const { value, attempts } = await llmCall({
        task: "plan",
        schema: RouterPlanSchema,
        messages: [
          { role: "system", content: ROUTER_SYSTEM_PROMPT },
          { role: "user", content: `${priorContext}User query: ${question}` },
        ],
        transport: options.llmTransport || config.llmTransport,
      });
      incCounter("router_plan_total", { source: "llm" }, 1, "Routing plans by source");
      const plan = await widenToEveryTracker(normalisePlan(value), question, threadContext, options.llmTransport || config.llmTransport);
      return { ...plan, plan_source: "llm", plan_attempts: attempts };
    } catch (err) {
      const reason = err?.code || "router_error";
      incCounter("router_plan_total", { source: "rule_fallback", reason }, 1, "Routing plans by source");
      warn({ module: "llmRouter", action: "ruleFallback", reason, err: err?.message, querySnippet: String(input.query || "").slice(0, 60) }, "LLM planner unavailable or invalid; using rule-based plan");
      const plan = getDeterministicFallbackPlan(question, `llm_${String(reason).toLowerCase()}`);
      return { ...plan, plan_source: "rule_fallback", plan_fallback_reason: reason };
    }
  },
});

export { getRouterChain };

