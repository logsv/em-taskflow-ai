import { MAX_ATTACHMENT_CHARS } from './attachmentContext.js';

/**
 * Which document a question is about when it does not say so ("five main pointers"): the file attached
 * earlier in this chat, or the only file in the document library.
 */

const PASTED_ATTACHMENT_RE = /\[Attachment:\s*/i;

/** The file name in "[Attachment: name]". Names may contain brackets: "[Guide]notes (7).pdf". */
export function pastedAttachmentName(text) {
  const q = String(text || '');
  const match = q.match(/\[Attachment:\s*([^\n]+?\.\w{1,5})\]/i)
    || q.match(/\[Attachment:\s*([^\]\n]+)\]/i)
    || q.match(/# Document Executive Context:\s*([^\n]+)/i);
  return match ? match[1].trim() : null;
}

/** Attachments to store with the message: those whose text is not already in it. */
export function attachmentsToSave(attachments, message = '') {
  return (Array.isArray(attachments) ? attachments : [])
    .filter((a) => String(a?.content || '').trim() && !String(message).includes(String(a.content).trim()))
    .map((a) => ({ filename: a.filename || 'file', content: String(a.content).slice(0, MAX_ATTACHMENT_CHARS) }));
}

/**
 * The file most recently attached in this thread, or null.
 * `active`: the previous answer was about it, so "it" or "the second point" refers to it.
 * @param {Array<{role: string, content: string, metadata?: Object}>} messages oldest first
 */
export function latestThreadAttachment(messages) {
  const all = Array.isArray(messages) ? messages : [];
  const last = all[all.length - 1];
  const active = last?.role === 'assistant'
    && last.metadata?.routingPlan?.intent_type === 'ATTACHMENT_DIRECT'
    && last.metadata?.selectedPath !== 'clarification';
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const m = all[i];
    if (m?.role !== 'user') continue;
    const saved = Array.isArray(m.metadata?.attachments) ? m.metadata.attachments.filter((a) => a?.content).pop() : null;
    if (saved) return { filename: saved.filename || 'file', content: saved.content, active };
    const filename = pastedAttachmentName(m.content);
    if (filename) {
      return { filename, content: m.content.replace(`[Attachment: ${filename}]`, '').trim(), active };
    }
  }
  return null;
}

/** A message for the chat history, without the file text pasted into it. */
export function withoutPastedDocument(content, keepChars = 200) {
  const text = String(content || '');
  if (!PASTED_ATTACHMENT_RE.test(text) || text.length <= keepChars + 100) return text;
  const start = text.search(PASTED_ATTACHMENT_RE);
  return `${text.slice(0, start + keepChars).trimEnd()}… [file text not repeated]`;
}

const OVERVIEW_WORDS = /^(points?|pointers?|summary|summari[sz]e|overview|highlights?|takeaways?|gist|tldr|insights?)$/;
const DOCUMENT_WORDS = /^(documents?|docs?|files?|pdf|attachments?|attached)$/;
const FILLER_WORDS = /^(\d+|one|two|three|four|five|six|seven|eight|nine|ten|main|key|important|top|major|most|critical|short|brief|quick|find|list|give|show|tell|get|extract|write|share|what|whats|are|is|s|please|can|could|you|me|i|need|want|the|a|an|this|that|it|its|of|in|from|for|about|to|and|as|bullet|bullets|uploaded|all|only|just|again|more)$/;

/** True when the question asks for main points or a summary and names no subject of its own. */
export function isOverviewQuestion(query) {
  const words = String(query || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return words.some((w) => OVERVIEW_WORDS.test(w))
    && words.every((w) => OVERVIEW_WORDS.test(w) || DOCUMENT_WORDS.test(w) || FILLER_WORDS.test(w));
}

export function mentionsDocument(query) {
  return (String(query || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).some((w) => DOCUMENT_WORDS.test(w));
}

/** The question asks for the document library, not a file in the chat. */
export function asksDocumentLibrary(query) {
  return /\bknowledge base\b|\bdocument library\b|\b(our|my|internal|all|uploaded)\s+(?:[\w-]+\s+){0,2}(documents|docs|documentation|pdfs|files|handbook)\b/i.test(String(query || ''));
}

export function attachmentPlan(filename, reason) {
  return {
    intent_type: 'ATTACHMENT_DIRECT',
    domains: [],
    must_use_tools: false,
    allow_rag: false,
    confidence: 1.0,
    reasoning_summary: `${reason}: "${filename}".`.slice(0, 300),
    plan_source: 'thread_attachment',
  };
}

/**
 * What to do with the thread's attachment for this question.
 * Before the planner runs (`plan` null), only a plain overview question is decided.
 * @returns {'use'|'ask'|null}
 */
export function threadAttachmentUse(query, plan, attachment, lowConfidence = false) {
  if (!attachment || asksDocumentLibrary(query)) return null;
  const overview = isOverviewQuestion(query);
  if (!plan) return overview && (attachment.active || mentionsDocument(query)) ? 'use' : null;
  const domains = Array.isArray(plan.domains) ? plan.domains : [];
  if (domains.some((d) => d !== 'rag') || plan.intent_type === 'DIRECT_LLM' || plan.intent_type === 'ATTACHMENT_DIRECT') return null;
  if (attachment.active) return 'use';
  if (plan.intent_type === 'CONTEXTUAL_SYNTHESIS') return null;
  if (overview && (lowConfidence || domains.length > 0)) return 'use';
  return lowConfidence ? 'ask' : null;
}

/** The library documents whose name contains every word of the reply. */
export function documentsNamedBy(reply, documents) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const skip = new Set(['the', 'a', 'an', 'one', 'file', 'document', 'doc', 'please', 'use', 'from']);
  const words = norm(reply).split(' ').filter((w) => w && !skip.has(w));
  if (words.length === 0) return [];
  const exact = documents.filter((d) => norm(d.filename) === norm(reply));
  if (exact.length > 0) return exact;
  return documents.filter((d) => words.every((w) => ` ${norm(d.filename)} `.includes(` ${w}`)));
}
