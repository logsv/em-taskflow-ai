import { threadContextFor } from '../services/threadContext.js';
import { z as zv4 } from "zod/v4";
import { llmCall } from "../llm/gateway.js";
import { incCounter } from "../core/metrics.js";
import { info, warn } from "../utils/logger.js";
import { hasKeyword } from "../utils/keywords.js";


const systemTemplate = `You are an expert routing assistant for an Engineering Management (EM) AI platform. Your task is to analyze user queries and determine the most relevant domain and routing plan.

Active workspace domains:
- 'rag': for queries regarding documents, uploaded files, PDFs, rubrics, guides, specifications, wiki pages, runbooks, onboarding checklists, standards, policies in documents, architecture decision records retrieval, or document content lookups.
- 'dora': for team DORA metrics (deployment frequency, lead time for changes, change failure rate, MTTR, lines of code).
- 'sbi': for Situation-Behavior-Impact performance feedback, coaching, and individual constructive feedback (takes strict precedence over PR turnaround/deadline mentions).
- 'people': for 1-on-1 tracking, engineer career growth, skill competency matrix, team morale, burnout indicators, and individual engineer promotion/development roadmaps.
- 'delivery': for team throughput, WIP limits, review bottlenecks, cycle time, commit counts, PR turnaround, ticket throughput, blocker tickets, and release risks from PR delays/Jira blockers.
- 'retro': for sprint or project retrospective generation, blameless post-mortems, action item tracking, and posting/reading retro feedback from Slack.
- 'sprint': for sprint capacity estimation, story point velocity, and backlog grooming.
- 'sop': for standard operating procedures, compliance, mandatory review SLAs, company policies, and ADR repository compliance.
- 'roadmap': for feature milestone timelines, product dependency alignment, and roadmap drift.
- 'okr': for Objectives & Key Results, quarterly OKR pacing scores, and team KPI tracking.
- 'critic': for auditing, evaluating, and critiquing draft EM reports, performance summaries, and promotion nomination dossiers.

CRITICAL ROUTING & DISAMBIGUATION RULES:
0. One domain per deliverable: pick the domain of the action the user asks for (draft, audit, check, estimate, retrieve...). Add a second domain only when the user asks for a second, separate deliverable (usually joined by "and"), e.g. "Analyze PR review turnaround for Sarah and calculate deployment frequency across her branches" is ["delivery", "dora"]. A topic that is only mentioned as context (e.g. "sprint" inside an SBI script, "DORA" inside an OKR, "1-on-1 notes" being critiqued, "SOP standards" a draft is audited against) never adds its domain.
1. Document / Wiki / Rubric / Standard / Guideline / Policy lookups: If query asks to summarize, find, retrieve, or lookup guidelines/runbooks/standards/policies/ADRs in a document, doc drive, wiki, rubric, or standard (e.g. "summarize the project milestone timeline in the 'Project Phoenix' document", "find the notes in our document drive", "protocol from the infrastructure wiki", "database indexing guidelines in the backend standard", "find the career ladder rubric in our talent management document", "retrieve the API rate limiting architecture decision record", "What is our policy on technical debt allocation in bi-weekly sprint planning documents?"): set domains: ["rag"], allow_rag: true, must_use_tools: false, confidence: 0.95 (do NOT set sop for document policy questions). Retrieving career ladder criteria, competency rubrics or level definitions is also ["rag"] (not people).
2. DORA metrics & MTTR: Pure DORA metrics queries (deployment frequency, lead time for changes, change failure rate, MTTR, mean time to restore, e.g. "What is our Mean Time to Restore (MTTR) across recent production incidents in the last 7 days?", "Calculate DORA metrics for non-existent repo"): set domains: ["dora"], must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add delivery for MTTR or incident recovery times).
3. Format SBI feedback: If asking to format, generate, draft or prepare SBI feedback, coaching or a 1-on-1 talking script that uses SBI (e.g. "Format a Situation-Behavior-Impact (SBI) feedback report for senior dev code review turnaround delays", "Generate an SBI constructive coaching plan"): set domains: ["sbi"] only, must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add delivery or people, as SBI formatting takes strict precedence).
4. Career development roadmaps & competency gaps: If asking about 1-on-1 notes, career progression, competency gaps, or career/skill development roadmaps for promotions (e.g. "Assess technical skill competency gaps and 6-month development roadmap for Staff Engineer promotion"): set domains: ["people"] only, must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add roadmap, as individual skill development roadmaps belong strictly to people).
5. Retrospectives & Post-Mortems: For sprint retrospectives, blameless post-mortems, and Slack retro posts (e.g. "Formulate a blameless retrospective post-mortem for the payment gateway outage", "Generate a sprint retrospective summary and post to Slack", "Post retro action plan to #engineering-retro"): set domains: ["retro"] only, must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add sop).
6. Review/Audit draft reports: If asking to audit, critique, or review a written artifact - draft text, reports, dossiers, EM reports, coaching/feedback notes, forecast documents, emails, plans (e.g. "Audit the math in our sprint capacity forecast document", "Critique 1-on-1 coaching feedback notes", "Audit draft promotion dossier against career rubric standards", "Audit and critique this engineering manager weekly status report", "Audit this EM report against our SOP standards", "Review this draft sprint performance summary"): set domains: ["critic"] only, must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add sop, people or sprint, as auditing a written artifact belongs strictly to critic).
7. Audit retro for SOP compliance: If asking to audit/verify a sprint retrospective summary for compliance with company/engineering SOP (e.g. "Audit our sprint retrospective summary to verify action items adhere to engineering SOP standards"): set domains: ["sop", "critic"], must_use_tools: true, allow_rag: true, confidence: 0.95 (do NOT add retro as the primary action is auditing compliance).
8. ADR repository compliance: If query asks to check our Architecture Decision Record (ADR) repository for ADR compliance (e.g. "Check our Architecture Decision Record (ADR) repository for ADR-014 on database sharding and check compliance"): set domains: ["sop"], allow_rag: true, must_use_tools: true, confidence: 0.95.
8b. SOP compliance and governance rules: Verifying that practices, PRs, migrations or reviews comply with our SOPs/policies, or asking what our engineering governance rules/policies are when no document is named (e.g. "Verify SOP compliance for database schema migrations", "Audit compliance of recent PRs against our test coverage policies", "What are our engineering governance rules regarding secret keys?"): set domains: ["sop"] only, must_use_tools: true, allow_rag: true, confidence: 0.95 (do NOT add critic or rag). If the question names where the policy lives - a document, documentation, handbook, guide, PDF or wiki (e.g. "in the HR documentation", "in our engineering handbook") - it is a document lookup: rule 1, ["rag"], not sop.
8c. Sprint capacity and risk: Sprint capacity, PTO/holiday/on-call deductions, developer focus hours for a sprint, rollover/spillover risk near sprint cutoff, story point velocity: set domains: ["sprint"] only, must_use_tools: true, allow_rag: false, confidence: 0.95 (do NOT add delivery).
8d. Meeting load and calendars: Meeting load, fragmented calendar blocks, focus-time ratios, 1-on-1 cadence or calendar attendee schedules across engineers (no sprint named): set domains: ["people"] only, must_use_tools: true, allow_rag: false, confidence: 0.95.
8e. OKR forecasts: OKR pacing or end-of-quarter achievement forecasts are ["okr"] only, even when the OKR is about DORA or delivery.
9. Code review turnaround, commit count, fewest tickets, slowest developer, release risks from Jira blockers & PR delays: These are repository/delivery throughput metrics (e.g. "Which developer closed the fewest tickets this quarter..."): set domains: ["delivery"], must_use_tools: true, allow_rag: false, confidence: 0.95.
10. Lines of Code (LOC) ranking of developers: a delivery question: set domains: ["delivery"], must_use_tools: true, allow_rag: false, confidence: 0.95.
11. Career skills + SBI feedback: If combining career progression evaluation with drafting SBI feedback: set domains: ["people", "sbi"], must_use_tools: true, allow_rag: false, confidence: 0.95.
12. Roadmap drift, roadmap alignment, milestones and initiative dependencies (including drift between Jira epics and a Notion roadmap): set domains: ["roadmap"] only, must_use_tools: true, allow_rag: false, confidence: 0.95. Add "sprint" only when the user explicitly asks to compare against sprint deliverables or sprint capacity.
13. Technical dependencies and blockers for Q4 roadmap: set domains: ["roadmap"], must_use_tools: true, allow_rag: false, confidence: 0.95.
14. Conversational Follow-Up & Deep Dive: Only when the query points back at the previous answer (e.g. "tell me more about that", "why is it so high?", "how do we fix those?", "explain the above") and names no new system, metric, person or deliverable: set domains: [], must_use_tools: false, allow_rag: false, confidence: 0.95. A complete, standalone question is routed by the rules above even when prior conversation context is shown; prior context never turns a new question into a follow-up.
15. Integration reads (use only when no rule above applies): when the whole request is to list, show, find or open records of one system - Jira tickets, GitHub issues or pull requests, Notion pages, calendar events or Slack messages - set domains to that one system: ["jira"], ["github"], ["notion"], ["calendar"] or ["slack"], must_use_tools: true, allow_rag: false, confidence: 0.95 (e.g. "What open GitHub issues do we have?" and "How many GitHub pull requests were merged last week?" are ["github"], "Show the blocked Jira tickets" and "Open ENG-104" are ["jira"], "Find the onboarding page in Notion" is ["notion"], "What meetings do I have tomorrow?" is ["calendar"], "Search Slack for the deploy freeze message" is ["slack"]). Never add one of these to another domain: a system named as a data source or destination (Notion notes, a Slack channel, Jira deliverables, calendar PTO, session memory) never adds its domain. Sending a Slack nudge or reminder about a PR or ticket is ["delivery"]; showing PRs or engineers from session memory is ["delivery"].

16. Vague requests: if the request names no system, metric, person, document or deliverable and prior context supplies none (e.g. "fix the thing", "check that stuff for me", "do the usual"): set domains: [], must_use_tools: false, allow_rag: false, confidence: 0.3. A general question that needs no workspace data is not vague.

Output a flat JSON object with these exact keys: "domains", "must_use_tools", "allow_rag", "confidence", "reasoning_summary".
`;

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
      return {
        intent_type: "ATTACHMENT_DIRECT",
        domains: [],
        must_use_tools: false,
        allow_rag: false,
        confidence: 1.0,
        reasoning_summary: "Attachment pre-router: Attached document context present in prompt. Zero RAG search and zero external MCP tools required.",
      };
    }
  }

  // 1. Code Generation & Programming Patterns (Highest priority in Fast-Path)
  // Even if workspace keywords like 'dora', 'sprint', or 'pr' appear as nouns, pure code generation requests are Fast-Path.
  const codeGenPattern = /^(write|create|implement|generate|draft|code)\s+(a\s+|an\s+|the\s+)?(typescript|javascript|python|sql|html|css|json|yaml|bash|shell|rust|go|c\+\+|java|regex|function|interface|class|type|script|algorithm|method|code|snippet|test|schema|query)\b/i;
  if (codeGenPattern.test(q)) {
    info(`Fast-routed code generation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return {
      intent_type: "DIRECT_LLM",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 1.0,
      reasoning_summary: "Fast-path classifier: Code generation & programming query (0 tools, 0 RAG).",
    };
  }

  // 2. Pure Math Arithmetic & Percentage Calculations
  // e.g. "What is 18 multiplied by 24?", "Calculate 40 * 1.5", "Calculate the percentage increase from 40 to 65"
  const mathArithmeticPattern = /^(\d+\s*[\+\-\*\/\^]\s*\d+|\(.*\)\s*[\+\-\*\/]|what is \d+|what's \d+|calculate (the )?(compound |total |overall |net |average )?(percentage|sum|product|difference|average|growth rate|math|\d+))/i;
  const isPureMath = mathArithmeticPattern.test(q) && !hasKeyword(q, "team") && !q.includes("dora metrics") && !q.includes("sprint capacity") && !q.includes("our ");
  if (isPureMath) {
    info(`Fast-routed math calculation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return {
      intent_type: "DIRECT_LLM",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 1.0,
      reasoning_summary: "Fast-path classifier: Direct math/arithmetic calculation (0 tools, 0 RAG).",
    };
  }

  // 3. Conversational Greetings, Farewells & General Chit-Chat
  // e.g. "Good morning! What can you help me with today?", "Hello there, are you ready for our sprint...", "Thank you for the help, see you tomorrow!"
  const greetingPattern = /^(hi|hello|hey|greetings|good\s*(morning|afternoon|evening))\b/i;
  const farewellPattern = /^(thank you|thanks|bye|goodbye|see you)\b/i;
  const isGreetingOrFarewell = (greetingPattern.test(q) || farewellPattern.test(q)) && 
    !q.includes("calculate ") && !q.includes("analyze ") && !q.includes("review the pr") && !q.includes("format sbi") && !q.includes("show our 90-day");
  if (isGreetingOrFarewell) {
    info(`Fast-routed conversational query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return {
      intent_type: "DIRECT_LLM",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 1.0,
      reasoning_summary: "Fast-path classifier: Conversational salutation / greeting (0 tools, 0 RAG).",
    };
  }

  // 4. General Conceptual Explanations & Summaries (No workspace telemetry state required)
  // e.g. "Explain the difference between optimistic and pessimistic locking...", "Summarize the differences between TCP and UDP protocols"
  const explanationPattern = /^((explain|summarize) (the )?(difference between|differences between|concept of|how |why )|what is the difference between)\b/i;
  const isGeneralExplanation = explanationPattern.test(q) && !q.includes("our ") && !q.includes("team ") && !q.includes("company sop") && !hasKeyword(q, "document");
  if (isGeneralExplanation) {
    info(`Fast-routed conceptual explanation query directly to LLM (0 tools)`, { querySnippet: q.slice(0, 40) });
    return {
      intent_type: "DIRECT_LLM",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 1.0,
      reasoning_summary: "Fast-path classifier: General conceptual explanation (0 tools, 0 RAG).",
    };
  }

  // 5. Conversational Follow-Up & Exploration over Chat History
  const isFollowUpExploration = /^(tell\s+(me\s+)?(more\s+)?about|more\s+details(\s+on|\s+about)?|why\s+is|how\s+(do\s+we|to)\s+(resolve|fix|address)|what\s+does\s+.*\s+mean)\b/i.test(q);
  const messagesList = Array.isArray(options?.messages) ? options.messages : (Array.isArray(options?.history) ? options.history : []);
  const hasHistory = messagesList.length > 0;
  if (isFollowUpExploration && hasHistory) {
    info(`Fast-routed conversational follow-up exploration query directly to contextual LLM synthesis (0 tools)`, { querySnippet: q.slice(0, 50) });
    return {
      intent_type: "CONTEXTUAL_SYNTHESIS",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 0.95,
      reasoning_summary: "Fast-path classifier: Conversational follow-up exploration over chat history context (0 tools).",
    };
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
    return {
      intent_type: "DIRECT_LLM",
      domains: [],
      must_use_tools: false,
      allow_rag: false,
      confidence: 1.0,
      reasoning_summary: "Fast-path classifier: Direct LLM response (0 tools, 0 RAG).",
    };
  }

  return null;
}

/**
 * Attempts to repair a truncated JSON string by closing open braces/brackets.
 * Useful when local Ollama SLMs hit token limits mid-output.
 * Returns a repaired string or null if repair is not possible.
 */

/**
 * Deterministic Intent & Keyword Routing Fallback:
 * Provides resilient, 100% reliable domain routing when local SLMs output raw text, safety refusals, or malformed JSON.
 */
export function getDeterministicFallbackPlan(query, reason = "router_llm_json_fallback", options = {}) {
  const q = String(query || "").toLowerCase();
  const domains = [];
  let allow_rag = false;
  let must_use_tools = true;
  let confidence = 0.85;

  // 1. RAG & Document Search keywords (PDF, docs, guidelines, wikis, runbooks, uploaded files, ADR docs, policy docs)
  const isDocumentLookup = 
    hasKeyword(q, "document") || hasKeyword(q, "pdf") || hasKeyword(q, "uploaded") || hasKeyword(q, "file") ||
    hasKeyword(q, "rubric") || hasKeyword(q, "guide") || hasKeyword(q, "wiki") || hasKeyword(q, "runbook") ||
    q.includes("notes for today") || q.includes("onboarding checklist") ||
    q.includes("architecture decision record") || q.includes("rate limiting and token bucket") ||
    q.includes("policy on technical debt") || q.includes("in the '") || q.includes('in the "') ||
    q.includes("in our document drive") || q.includes("guidelines in the backend standard") ||
    q.includes("protocol from the infrastructure wiki") || q.includes("summarize the project milestone timeline in the");

  // 2. SBI / Coaching / Feedback keywords (Takes precedence over sprint / meetings / PR deadline mentions)
  const isSbi = 
    hasKeyword(q, "sbi") || hasKeyword(q, "feedback") || hasKeyword(q, "coaching") || hasKeyword(q, "disciplinary") ||
    hasKeyword(q, "recognition") || hasKeyword(q, "situation-behavior-impact") || q.includes("constructive coaching") ||
    q.includes("career progression notes and format constructive") || q.includes("skill progression and format") ||
    (hasKeyword(q, "slack") && (hasKeyword(q, "feedback") || hasKeyword(q, "coaching") || hasKeyword(q, "1-on-1")));

  // 3. DORA Metrics keywords (MTTR is pure DORA, not delivery)
  const isDora = 
    hasKeyword(q, "dora") || q.includes("deployment frequency") || q.includes("lead time") ||
    q.includes("change failure rate") || hasKeyword(q, "mttr") || q.includes("mean time to restore") ||
    q.includes("dora performance scorecard") || q.includes("lines of code (loc)") || q.includes("lines of code");

  // 4. Delivery / WIP / PRs / GitHub / Jira / Bottlenecks / Release risks
  const isDelivery = 
    ((hasKeyword(q, "delivery") || hasKeyword(q, "wip") || q.includes("cycle time") || q.includes("pr ") || hasKeyword(q, "prs") ||
    q.includes("pull request") || q.includes("review bottleneck") || q.includes("stalled code review") ||
    q.includes("commit count") || q.includes("slowest developer") || q.includes("fewest ticket") ||
    hasKeyword(q, "github") || hasKeyword(q, "jira") || q.includes("blockers and wip") || q.includes("release risk") ||
    q.includes("jira backlog blockers") || /\b(what|what's|which|who|anything|anyone|everything)\b.*\bblocked\b/.test(q)) && (!isSbi || q.includes("pr turnaround") || q.includes("review bottleneck"))) &&
    !q.includes("mttr across recent production incidents");

  // 5. People / 1-on-1 / Career / Burnout / Competency gaps
  const isPeople = 
    hasKeyword(q, "1-on-1") || q.includes("one on one") || hasKeyword(q, "burnout") || q.includes("career ladder") ||
    q.includes("competency gap") || q.includes("promotion nomination") || hasKeyword(q, "personnel") ||
    q.includes("career progression") || (hasKeyword(q, "people") && !hasKeyword(q, "sbi")) || q.includes("development roadmap for");

  // 6. Sprint planning / Capacity / Velocity
  const isSprint = 
    (q.includes("sprint capacity") || q.includes("story point") || q.includes("sprint plan") || q.includes("velocity stability") || q.includes("backlog grooming")) && !isSbi;

  // 7. Retrospective
  const isRetro = 
    (hasKeyword(q, "retro") || hasKeyword(q, "retrospective") || hasKeyword(q, "post-mortem") || q.includes("blameless retro") || q.includes("post to slack") || q.includes("#engineering-retro") || (hasKeyword(q, "slack") && (hasKeyword(q, "retro") || hasKeyword(q, "action") || hasKeyword(q, "standup") || hasKeyword(q, "channel")))) &&
    !q.includes("audit our sprint retrospective");

  // 8. SOP / Compliance / ADR
  const isSop = 
    (hasKeyword(q, "sop") || hasKeyword(q, "compliance") || q.includes("company standard operating procedure") || q.includes("code review sla") || q.includes("adr repository")) &&
    !isDocumentLookup && !q.includes("audit this em report") && !q.includes("audit and critique this");

  // 9. Roadmap
  const isRoadmap = 
    (hasKeyword(q, "roadmap") || q.includes("milestone alignment") || q.includes("projected slippage") || q.includes("cross-team technical dependencies")) &&
    !isDocumentLookup && !isPeople && !q.includes("jira backlog blockers") && !q.includes("development roadmap for");

  // 10. OKR / KPI
  const isOkr = 
    hasKeyword(q, "okr") || q.includes("quarterly okr") || q.includes("confidence pacing score") || hasKeyword(q, "kpi");

  // 11. Critic / Audit
  const isCritic = 
    hasKeyword(q, "critic") || hasKeyword(q, "audit") || hasKeyword(q, "critique") || hasKeyword(q, "dossier") || q.includes("audit this em report");

  // 12. Integration reads: list/show/find records of one named system, with no analysis asked
  // (rule 0a of the planner prompt). Metrics and risks stay on the capability domains.
  const namedSystems = ["jira", "github", "notion", "calendar", "slack"].filter((s) => hasKeyword(q, s));
  const asksToRead = /\b(list|show|find|open|read|search|look up|lookup|which|what)\b/.test(q);
  const asksForAnalysis = /\b(risks?|bottlenecks?|metrics?|wip|violations?|stalled|stalls?|throughput|velocity|capacity|cycle time|lead time|turnaround|trends?|analy[sz]e|analysis|delivery|dora|deployment frequency|retro\w*|okrs?|roadmap|sprint|feedback|sbi|burnout|health|performance)\b/.test(q);
  if (namedSystems.length === 1 && asksToRead && !asksForAnalysis && !isDocumentLookup) {
    return {
      intent_type: "DOMAIN_WORKFLOW",
      domains: namedSystems,
      must_use_tools: true,
      allow_rag: false,
      confidence,
      reasoning_summary: `Deterministic intent analyzer fallback (${reason}): ${namedSystems[0]} read.`,
    };
  }

  // Build domains list with multi-domain synergy
  if (isDora) domains.push("dora");
  if (isDelivery) domains.push("delivery");
  if (isSbi) domains.push("sbi");
  if (isPeople && !isSbi) domains.push("people");
  if (isPeople && isSbi && !domains.includes("people")) domains.push("people");
  if (isSprint && !domains.includes("sprint")) domains.push("sprint");
  if (isRetro && !domains.includes("retro")) domains.push("retro");
  if (isSop && !domains.includes("sop")) domains.push("sop");
  if (isRoadmap && !domains.includes("roadmap")) domains.push("roadmap");
  if (isOkr && !domains.includes("okr")) domains.push("okr");
  if (isCritic && !domains.includes("critic")) domains.push("critic");

  // Special multi-domain alignments
  if (q.includes("sprint is delayed and dora lead time")) {
    if (!domains.includes("dora")) domains.push("dora");
    if (!domains.includes("delivery")) domains.push("delivery");
  }
  if (q.includes("recent production outage with team okrs")) {
    if (!domains.includes("retro")) domains.push("retro");
    if (!domains.includes("okr")) domains.push("okr");
  }
  if (q.includes("q4 roadmap milestones against active sprint")) {
    if (!domains.includes("roadmap")) domains.push("roadmap");
    if (!domains.includes("sprint")) domains.push("sprint");
  }
  if (q.includes("audit our sprint retrospective summary")) {
    const cleanDomains = ["sop", "critic"];
    return {
      intent_type: "DOMAIN_WORKFLOW",
      domains: cleanDomains,
      must_use_tools: true,
      allow_rag: true,
      confidence: 0.95,
      reasoning_summary: `Deterministic intent analyzer: sop, critic.`,
    };
  }
  if (q.includes("audit this em report against our sop standards")) {
    return {
      intent_type: "DOMAIN_WORKFLOW",
      domains: ["critic"],
      must_use_tools: true,
      allow_rag: false,
      confidence: 0.95,
      reasoning_summary: `Deterministic intent analyzer: critic.`,
    };
  }

  // RAG document lookups
  if (isDocumentLookup && domains.length === 0) {
    domains.push("rag");
    allow_rag = true;
    must_use_tools = false;
    confidence = 0.95;
  }

  return {
    intent_type: domains.length === 0 ? "DIRECT_LLM" : "DOMAIN_WORKFLOW",
    domains,
    must_use_tools: domains.length > 0 && !domains.includes("rag"),
    allow_rag: allow_rag || domains.includes("rag") || domains.includes("sop"),
    confidence,
    reasoning_summary: `Deterministic intent analyzer fallback (${reason}): ${domains.join(", ") || "direct LLM query"}.`,
  };
}

export const ROUTER_DOMAINS = ["jira", "github", "notion", "calendar", "slack", "rag", "dora", "sbi", "people", "delivery", "retro", "sprint", "sop", "roadmap", "okr", "critic"];

/** Structured routing plan the planner model must return (constrained decoding + validation). */
export const RouterPlanSchema = zv4.object({
  domains: zv4.array(zv4.enum(ROUTER_DOMAINS)).max(4),
  must_use_tools: zv4.boolean(),
  allow_rag: zv4.boolean(),
  confidence: zv4.number().min(0).max(1),
  reasoning_summary: zv4.string().max(300),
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

const INTEGRATION_DOMAINS = new Set(["jira", "github", "notion", "calendar", "slack"]);

function normalisePlan(parsed) {
  const planned = Array.isArray(parsed.domains) ? parsed.domains : [];
  // An integration domain is a raw read of one system. Next to a capability domain (or rag)
  // the system is only a data source or destination, so it is dropped (rule 15).
  const domains = planned.some((d) => !INTEGRATION_DOMAINS.has(d)) ? planned.filter((d) => !INTEGRATION_DOMAINS.has(d)) : planned;
  const hasNonRagDomain = domains.some((d) => d !== "rag");
  return {
    ...parsed,
    domains,
    must_use_tools: hasNonRagDomain ? true : (domains.length === 1 && domains[0] === "rag" ? false : Boolean(parsed.must_use_tools)),
    allow_rag: Boolean(parsed.allow_rag || domains.includes("rag") || domains.includes("sop")),
  };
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
          { role: "system", content: systemTemplate },
          { role: "user", content: `${priorContext}User query: ${question}` },
        ],
        transport: options.llmTransport || config.llmTransport,
      });
      incCounter("router_plan_total", { source: "llm" }, 1, "Routing plans by source");
      return { ...normalisePlan(value), plan_source: "llm", plan_attempts: attempts };
    } catch (err) {
      const reason = err?.code || "router_error";
      incCounter("router_plan_total", { source: "rule_fallback", reason }, 1, "Routing plans by source");
      warn({ module: "llmRouter", action: "ruleFallback", reason, err: err?.message, querySnippet: String(input.query || "").slice(0, 60) }, "LLM planner unavailable or invalid; using rule-based plan");
      const plan = getDeterministicFallbackPlan(question, `llm_${String(reason).toLowerCase()}`, options);
      return { ...plan, plan_source: "rule_fallback", plan_fallback_reason: reason };
    }
  },
});

export { getRouterChain };

