/**
 * Summary agent: writes the one final chat answer for tool-backed paths (capability pipeline,
 * integration supervisor) from the domain agents' drafts and the tools' structured data.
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
import { SUMMARY_AGENT_SYSTEM_PROMPT } from './prompts.js';

/** Paths whose answer is assembled from several tools and gets one composed answer. */
export const COMPOSED_PATHS = new Set(['capability-pipeline', 'integration-supervisor']);

const MAX_EVIDENCE_CHARS = 12000;

let testLlm = null;
/** Test hook: the LLM call to use under NODE_ENV=test (null: summary agent skipped in tests). */
export function setSummaryAgentLlmForTests(fn) {
  testLlm = fn || null;
}
const MAX_DRAFT_CHARS = 8000;

export const SummarySchema = z.object({
  headline: z.string().min(1).max(160),
  answer: z.string().min(1),
  key_findings: z.array(z.string()).max(8).default([]),
  risks: z.array(z.string()).max(6).default([]),
  decisions_needed: z.array(z.string()).max(5).default([]),
  next_steps: z.array(z.string()).max(6).default([]),
});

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

const bullets = (title, items) => (items.length ? `\n\n**${title}**\n${items.map((i) => `- ${i}`).join('\n')}` : '');

/** Render the structured answer as Markdown, then re-attach the preserved draft sections. */
export function renderSummary(value, preserved) {
  const parts = [`### ${value.headline.trim()}`];
  if (preserved.notices.length) parts.push(preserved.notices.join('\n'));
  parts.push(value.answer.trim());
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
 * @param {Function} [args.llm] test seam (defaults to llmCall)
 * @returns {Promise<string>} the answer to show
 */
export async function composeFinalAnswer({ query, draft, evidence = [], decision, llm }) {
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

  const evidenceTexts = evidenceToTexts(evidence);
  const preserved = preservedSections(text);
  try {
    const res = await callLlm({
      task: 'compose',
      schema: SummarySchema,
      messages: [
        { role: 'system', content: SUMMARY_AGENT_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `QUESTION:\n${query}\n\nDRAFT (from the domain tools):\n${truncate(text, MAX_DRAFT_CHARS)}\n\nEVIDENCE (structured tool data):\n${truncate(evidenceTexts.join('\n'), MAX_EVIDENCE_CHARS)}`,
        },
      ],
    });
    const answer = renderSummary(res.value, preserved);
    const figures = checkComposedFigures(answer, text, evidenceTexts, decision, query);
    if (figures.length) {
      record(false, 'unsupported_figures', { unsupported: figures.slice(0, 8) });
      decision.reasons?.push(`summary_agent_unsupported_figures:${figures.length}`);
      return draft;
    }
    record(true, 'ok', { attempts: res.attempts });
    return answer;
  } catch (err) {
    recordHandledError('agent.summaryAgent.compose', err);
    record(false, err?.code ? String(err.code).toLowerCase() : 'llm_error');
    return draft;
  }
}
