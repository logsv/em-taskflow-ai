/**
 * Finds the text a review question is about. The question itself is never the report: with no text
 * to read, the critic asks for it instead of giving a verdict on the request.
 */
const MIN_REPORT_WORDS = 8;
const MIN_QUOTE_WORDS = 4;

const REQUEST_START_RE = /^\s*(?:(?:please|can you|could you)\s+)*(?:audit|critique|review|check|proofread|verify|evaluate)\b/i;

// "this report", "that DORA summary", "your last answer", "the above". A draft the user calls "our"
// or "my" is not in the thread, so it does not count.
const PREVIOUS_ANSWER_RE = /\b(?:(?:this|that)\s+(?:[\w-]+\s+){0,2}?(?:report|answer|summary|forecast|scorecard|analysis|response)|(?:the\s+above|(?:your|the)\s+(?:last|previous)\s+(?:[\w-]+\s+)?(?:report|answer|summary|forecast|scorecard|analysis|response)|your\s+(?:answer|response)))\b/i;

const wordCount = (text) => (String(text || '').match(/\S+/g) || []).length;

/** The report text written in the question, without the request around it, or ''. */
export function pastedReport(query) {
  const text = String(query || '').trim();
  const newline = text.indexOf('\n');
  if (newline !== -1) {
    const body = REQUEST_START_RE.test(text) ? text.slice(newline + 1).trim() : text;
    if (wordCount(body) >= MIN_REPORT_WORDS) return body;
  }
  const quoted = text.match(/["“]([^"”]+)["”]/)?.[1] || '';
  if (wordCount(quoted) >= MIN_QUOTE_WORDS) return quoted.trim();
  const colon = text.search(/:\s/);
  const afterColon = colon === -1 ? '' : text.slice(colon + 1).trim();
  return wordCount(afterColon) >= MIN_REPORT_WORDS ? afterColon : '';
}

/**
 * @param {string} query
 * @param {string|null} [previousAnswer] the assistant answer just before this question, as shown
 * @returns {{ draft_response: string, subject?: string }} critic tool input; empty text when there is none
 */
export function reportToReview(query, previousAnswer = null) {
  const pasted = pastedReport(query);
  if (pasted) return { draft_response: pasted, subject: 'the text in your message' };
  if (previousAnswer && PREVIOUS_ANSWER_RE.test(String(query || ''))) {
    return { draft_response: String(previousAnswer), subject: 'the previous answer in this chat' };
  }
  return { draft_response: '' };
}
