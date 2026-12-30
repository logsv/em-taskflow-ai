/**
 * Summary agent: writes the one final chat answer for tool-backed paths (capability pipeline,
 * integration agents) from the tools' drafts and the tools' structured data.
 *
 * - Local LLM only, through llm/gateway.js (task 'compose', model from llm/models.js) with a schema.
 * - Every figure in the composed answer must appear in the draft, the evidence or the question
 *   (pipeline/verifier.js). Otherwise, or when the model fails or times out, the deterministic
 *   draft is returned unchanged and the reason is recorded. Nothing is estimated.
 * - Sections the reader must not lose (sources that returned nothing, cached-data notices) are
 *   copied from the draft verbatim, not re-written by the model. The draft's unverified-figure
 *   warning is not copied: it describes the draft. Figures it flagged stay unsupported in the
 *   composed answer unless the evidence has them, so a composed answer either drops them or is
 *   rejected (and the draft is shown with its warning).
 */
import { z } from 'zod/v4';
import { llmCall } from '../llm/gateway.js';
import { extractFigures, verifyFigures } from '../pipeline/verifier.js';
import { incCounter } from '../core/metrics.js';
import { recordHandledError } from '../core/safe.js';
import { DEFAULT_CHAT_CONTEXT_TOKENS } from '../llm/models.js';
import { RECORD_LIST_RULES, SUMMARY_AGENT_SYSTEM_PROMPT } from './prompts.js';
import { describeWorkItems, isShortList, onlyWorkItems, renderWorkItems, workItemsIn } from './workItems.js';

/** Paths whose answer is assembled from several tools and gets one composed answer. */
export const COMPOSED_PATHS = new Set(['capability-pipeline', 'integration-agents']);

// The whole prompt must fit the model's window with room for the answer: Ollama cuts the start of a
// longer prompt without an error, which dropped the first topics of multi-topic answers.
const ANSWER_TOKENS = 1100;
const FIXED_PROMPT_TOKENS = 450; // system prompt, section labels
const CHARS_PER_TOKEN = 3; // tool data is JSON, links and tables, denser than prose
const PROMPT_CHARS = (DEFAULT_CHAT_CONTEXT_TOKENS - ANSWER_TOKENS - FIXED_PROMPT_TOKENS) * CHARS_PER_TOKEN;
const MAX_QUESTION_CHARS = 1200;
const DRAFT_SHARE = 0.6;

let testLlm = null;
/** Test hook: the LLM call to use under NODE_ENV=test (null: summary agent skipped in tests). */
export function setSummaryAgentLlmForTests(fn) {
  testLlm = fn || null;
}

export const SummarySchema = z.object({
  headline: z.string().min(1).max(160),
  answer: z.string().min(1),
  key_findings: z.array(z.string()).max(8).default([]),
  risks: z.array(z.string()).max(6).default([]),
  decisions_needed: z.array(z.string()).max(5).default([]),
  next_steps: z.array(z.string()).max(6).default([]),
});

// Decided first, so the model does not write out records that are listed under its answer anyway.
const UserAsksFor = z.object({ user_asks_for: z.enum(['the_records', 'something_else']) });

/** Links the sources do not contain are made up: keep their text only. */
export function dropUnknownLinks(text, sources) {
  return String(text).replace(/\[([^\]\n]*)\]\(([^)\s]*)\)?/g, (link, label, url) => (url && link.endsWith(')') && sources.some((s) => s.includes(url)) ? link : label));
}

const UNVERIFIED_NOTICE_RE = /^>\s.*Unverified/;

/** Lines the reader must keep: "> 🕒 From the cached…", "> ⚠️ …", and the "Not included" block. */
export function preservedSections(draft = '') {
  const text = String(draft || '');
  const notices = text.split('\n')
    .filter((l) => /^>\s/.test(l) && !UNVERIFIED_NOTICE_RE.test(l) && /cached live result|snapshot|unavailable|nearest window|Notice/i.test(l))
    .map((l) => l.trim());
  const notIncluded = text.match(/#### (?:Not included|I could not get data)[\s\S]*?(?=\n#{1,4} |\n> |$)/);
  return { notices: [...new Set(notices)], notIncluded: notIncluded ? notIncluded[0].trim() : null };
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}\n…(truncated)` : s;
}

/** Evidence as compact text for the prompt and the figure check. */
export function evidenceToTexts(evidence = []) {
  return (Array.isArray(evidence) ? evidence : []).map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).filter(Boolean);
}

/** Shorten texts to a shared limit. Short ones keep their full length and leave the rest to the others. */
export function fitTexts(texts, limit) {
  const out = [...texts];
  let left = limit;
  const order = texts.map((t, i) => i).sort((a, b) => texts[a].length - texts[b].length);
  order.forEach((i, n) => {
    const share = Math.max(0, Math.floor(left / (order.length - n)));
    if (out[i].length > share) out[i] = `${out[i].slice(0, share)}…(shortened)`;
    left -= Math.min(texts[i].length, share);
  });
  return out;
}

const TOPIC_TITLES = { dora: 'DORA metrics', delivery: 'Delivery', sbi: 'SBI feedback', people: 'People', sprint: 'Sprint', retro: 'Retrospective', roadmap: 'Roadmap', okr: 'OKRs', sop: 'SOP compliance', critic: 'Report review' };

// The tool asked the user for something it needs: who is meant, or the text to work on.
const ASK_STATUSES = new Set(['NEEDS_ENGINEER', 'NEEDS_INPUT']);

/** A report covering every person on the roster: the model must not drop or mix up anyone. */
const isTeamReport = (e) => Array.isArray(e.data.team_members);

/** Shown as the tool wrote it: a question to the user, a list of actions with their owners, or a team report. */
const isVerbatim = (e) => ASK_STATUSES.has(e.data.status) || Array.isArray(e.data.action_items) || isTeamReport(e);

/** Tool runs to summarise, and the ones whose own text is the answer. */
function splitEvidence(evidence) {
  const items = (Array.isArray(evidence) ? evidence : []).filter((e) => e && typeof e === 'object' && e.domain && typeof e.data?.summary === 'string');
  const verbatim = items.filter(isVerbatim);
  return { topics: items.filter((e) => !verbatim.includes(e)), verbatim };
}

/** The user message: every topic gets a fair share of the space, so none is cut off. */
export function buildComposePrompt({ query, draft, evidence = [], topics = [], threadContext = '' }) {
  const question = truncate(query, MAX_QUESTION_CHARS);
  const space = PROMPT_CHARS - question.length - threadContext.length;
  const drafts = topics.length > 1 ? topics.map((t) => t.data.summary) : [draft];
  const fitted = fitTexts(drafts, Math.floor(space * DRAFT_SHARE));
  const draftText = topics.length > 1 ? topics.map((t, i) => `## ${t.domain}\n${fitted[i]}`).join('\n\n') : fitted[0];
  // The summary is already in the draft; sending it twice only uses up space.
  const data = evidenceToTexts(evidence.map((e) => (e?.data?.summary ? { ...e, data: { ...e.data, summary: undefined }, provenance: undefined } : e)));
  const evidenceText = fitTexts(data, space - draftText.length).join('\n');
  return `${threadContext ? `${threadContext}\n\n` : ''}QUESTION:\n${question}\n\nDRAFT (from the domain tools):\n${draftText}\n\nEVIDENCE (structured tool data):\n${evidenceText}`;
}

const bullets = (title, items) => (items.length ? `\n\n**${title}**\n${items.map((i) => `- ${i}`).join('\n')}` : '');

/** Render the structured answer as Markdown, then re-attach the preserved draft sections. */
export function renderSummary(value, preserved) {
  const parts = [`### ${value.headline.trim()}`];
  if (preserved.notices.length) parts.push(preserved.notices.join('\n'));
  parts.push(value.answer.trim());
  for (const [domain, finding] of Object.entries(value.topics || {})) {
    parts.push(`**${TOPIC_TITLES[domain] || domain}:** ${String(finding).trim()}`);
  }
  let body = parts.join('\n\n');
  body += bullets('Key findings', value.key_findings);
  body += bullets('Risks', value.risks);
  body += bullets('Decisions needed', value.decisions_needed);
  body += bullets('Next steps', value.next_steps);
  if (preserved.notIncluded) body += `\n\n${preserved.notIncluded}`;
  return body;
}

/**
 * Figures in the composed answer that no source supports. The draft counts as a source without its
 * unverified-figure warning, and a figure the draft's own check flagged
 * (decision.verification.figures) counts only if the evidence or the question has it.
 * @returns {string[]} unsupported figures as written
 */
export function checkComposedFigures(answer, draft, evidenceTexts, decision, query) {
  const draftBody = String(draft || '').split('\n').filter((l) => !UNVERIFIED_NOTICE_RE.test(l)).join('\n');
  const unsupported = verifyFigures(answer, [draftBody, ...evidenceTexts], { query }).unsupported;
  const flagged = new Set((decision.verification?.figures?.unsupported || [])
    .flatMap((raw) => extractFigures(String(raw)).map((f) => f.n)));
  if (flagged.size) {
    for (const raw of verifyFigures(answer, evidenceTexts, { query }).unsupported) {
      if (extractFigures(raw).some((f) => flagged.has(f.n))) unsupported.push(raw);
    }
  }
  return [...new Set(unsupported)];
}

/**
 * @param {object} args
 * @param {string} args.query
 * @param {string} args.draft the deterministic answer the path produced (domain-agent summaries)
 * @param {Array<object|string>} [args.evidence] tool runs / tool outputs the draft was built from
 * @param {object} args.decision mutated: decision.summaryAgent = { composed, reason, attempts? }
 * @param {string} [args.threadContext] short context block for this flow (services/threadContext.js)
 * @param {Function} [args.llm] test seam (defaults to llmCall)
 * @returns {Promise<string>} the answer to show
 */
export async function composeFinalAnswer({ query, draft, evidence = [], decision, threadContext = '', llm }) {
  // Specs never reach a real model unless they inject one.
  const callLlm = llm || (process.env.NODE_ENV === 'test' ? testLlm : llmCall);
  const record = (composed, reason, extra = {}) => {
    decision.summaryAgent = { composed, reason, ...extra };
    incCounter('summary_agent_total', { outcome: composed ? 'composed' : reason }, 1, 'Final answers by summary agent outcome');
  };

  const text = String(draft || '').trim();
  if (!COMPOSED_PATHS.has(decision.selectedPath)) {
    decision.summaryAgent = { composed: false, reason: 'path_not_composed' };
    return draft;
  }
  if (!text || decision.verification?.grounded === false) {
    record(false, 'no_grounded_evidence');
    return draft;
  }

  if (!callLlm) {
    decision.summaryAgent = { composed: false, reason: 'disabled_in_tests' };
    return draft;
  }

  const { topics, verbatim } = splitEvidence(evidence);
  if (verbatim.length > 0 && topics.length === 0) {
    // The answer is a question to the user or a finished action list; there is nothing to summarise.
    const has = (test) => verbatim.some((e) => test(e.data));
    record(false, has((d) => d.status === 'NEEDS_ENGINEER') ? 'asked_for_engineer'
      : has((d) => Array.isArray(d.action_items)) ? 'action_items' : verbatim.some(isTeamReport) ? 'team_report' : 'asked_for_input');
    return draft;
  }
  const evidenceTexts = evidenceToTexts(evidence);
  const preserved = preservedSections(text);
  const workItems = workItemsIn(evidence);
  // Only tickets, issues or pull requests were read: the model gets their exact counts, not every record.
  const listOnly = topics.length === 0 && onlyWorkItems(evidence);
  // Without a usable answer the records are shown as they are; a list draft is the model's own retelling.
  const fallback = listOnly ? renderWorkItems(workItems, true) : draft;
  if (listOnly && decision.routingPlan?.plan_source === 'follow_up') {
    // A count and a list, which code has exactly. The model argued with the filter ("none are overdue").
    record(false, 'follow_up_list');
    const total = workItems.reduce((n, group) => n + group.total, 0);
    return `### ${total === 0 ? 'None of those records match' : `${total} of those records match`}\n\n${fallback}`;
  }
  try {
    // A team report is shown in full above the composed text; the model writes only about the other topic.
    const composeDraft = topics.length === 1 && verbatim.some(isTeamReport) ? topics[0].data.summary : text;
    const res = await callLlm({
      task: 'compose',
      schema: (listOnly ? UserAsksFor : z.object({})).extend({
        ...SummarySchema.shape,
        // The lists carry their own counts, written from the data.
        ...(listOnly ? { key_findings: z.array(z.string()).max(0).default([]) } : {}),
        // One required field per topic: the model cannot leave out part of a multi-topic question.
        ...(topics.length > 1 ? { topics: z.object(Object.fromEntries(topics.map((t) => [t.domain, z.string().min(1)]))) } : {}),
      }),
      maxTokens: ANSWER_TOKENS,
      messages: [
        { role: 'system', content: SUMMARY_AGENT_SYSTEM_PROMPT },
        {
          role: 'user',
          content: listOnly
            ? buildComposePrompt({ query, draft: `${RECORD_LIST_RULES}\n\n${describeWorkItems(workItems)}`, threadContext })
            : buildComposePrompt({ query, draft: composeDraft, evidence: evidence.filter((e) => !verbatim.includes(e)), topics, threadContext }),
        },
      ],
    });
    const asWritten = (items) => items.map((e) => e.data.summary);
    const answer = [...asWritten(verbatim.filter(isTeamReport)), renderSummary(res.value, preserved), ...asWritten(verbatim.filter((e) => !isTeamReport(e)))].join('\n\n');
    // Copied from the tool data, so not part of the figure check, which is for text the model wrote.
    const withItems = (body) => [listOnly ? dropUnknownLinks(body, workItems.flatMap((g) => g.items.map((i) => i.url || ''))) : body, renderWorkItems(workItems, res.value.user_asks_for === 'the_records' || (listOnly && isShortList(workItems)))].filter(Boolean).join('\n\n');
    // Ticket keys hold numbers too (SCRUM-30), so a count is checked against the counts, not the records.
    const figures = checkComposedFigures(answer, listOnly ? '' : text, listOnly ? [describeWorkItems(workItems)] : evidenceTexts, decision, query);
    if (figures.length) {
      record(false, 'unsupported_figures', { unsupported: figures.slice(0, 8) });
      decision.reasons?.push(`summary_agent_unsupported_figures:${figures.length}`);
      return listOnly ? fallback : withItems(draft);
    }
    record(true, 'ok', { attempts: res.attempts, ...(listOnly ? { userAsksFor: res.value.user_asks_for } : {}) });
    return withItems(answer);
  } catch (err) {
    recordHandledError('agent.summaryAgent.compose', err);
    record(false, err?.code ? String(err.code).toLowerCase() : 'llm_error');
    return fallback;
  }
}
