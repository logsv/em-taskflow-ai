/**
 * What each agent is told about the conversation so far.
 *
 * No agent receives the thread's messages as they are. Each flow gets a short context block, placed
 * before the question, holding only what that flow uses, within its own token limit. The local
 * model's window (llm/models.js) holds prompt and answer together, and Ollama silently cuts the start
 * of a prompt that does not fit, so an oversized context loses the instructions or the evidence.
 */

/**
 * tokens:  limit for the whole block
 * answers: include the assistant's earlier answers. Off where old figures could be repeated as if
 *          they were current (the summary agent writes from this turn's live data only).
 */
export const FLOW_CONTEXT = {
  planner: { tokens: 200, answers: true },
  integration: { tokens: 300, answers: true },
  compose: { tokens: 120, answers: false },
  direct: { tokens: 800, answers: true },
};

const MIN_USEFUL_TOKENS = 12;
const STOP_WORDS = new Set(['what', 'when', 'where', 'which', 'about', 'show', 'give', 'tell', 'this', 'that', 'these', 'those', 'with', 'from', 'have', 'does', 'please', 'their', 'there', 'your', 'them', 'they', 'then', 'than', 'also', 'more', 'were', 'been', 'will', 'would', 'could', 'should']);

/**
 * Rough token count for budgeting (about 4 characters per token for English text and markdown).
 * The local model's tokenizer is not available here; this errs slightly high for prose.
 */
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

const textOf = (m) => (typeof m?.content === 'string' ? m.content : '').replace(/\s+/g, ' ').trim();
const clip = (text, tokens) => (estimateTokens(text) <= tokens ? text : `${text.slice(0, Math.max(0, tokens * 4 - 1)).trimEnd()}…`);
const termsOf = (text) => new Set(String(text || '').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 3 && !STOP_WORDS.has(w)));

/**
 * The context block for one flow, or '' when the thread has nothing it needs.
 * Order of importance: thread memory (person, topic, summary), the last exchange, then older
 * messages that share a word with the question.
 * @param {keyof typeof FLOW_CONTEXT} flow
 * @param {Array<{role: string, content: string}>} messages from optimizeChatHistory, oldest first
 * @param {string} [query]
 */
export function threadContextFor(flow, messages = [], query = '') {
  const { tokens, answers } = FLOW_CONTEXT[flow];
  const all = Array.isArray(messages) ? messages : [];
  const memory = all.filter((m) => m?.role === 'system').map(textOf).filter(Boolean).join(' ');
  const turns = all.filter((m) => m?.role === 'user' || (answers && m?.role === 'assistant'))
    .map((m, index) => ({ index, role: m.role, text: textOf(m) }))
    .filter((t) => t.text);
  if (!memory && turns.length === 0) return '';

  const wanted = termsOf(query);
  const lastExchange = turns.slice(answers ? -2 : -1);
  const related = turns.slice(0, turns.length - lastExchange.length)
    .filter((t) => [...termsOf(t.text)].some((w) => wanted.has(w)))
    .reverse();

  const header = '[Conversation so far]';
  let left = tokens - estimateTokens(header);
  const memoryLine = memory ? clip(memory, Math.floor(left * 0.4)) : '';
  left -= estimateTokens(memoryLine);
  const picked = [];
  // The user's words first: an answer is long and must not push the question out.
  for (const turn of [...lastExchange.sort((a, b) => (a.role === 'user' ? 0 : 1) - (b.role === 'user' ? 0 : 1)), ...related]) {
    if (left < MIN_USEFUL_TOKENS) break;
    // One long answer may not use up the space of everything after it.
    const line = turn.role === 'assistant' ? clip(`Assistant: ${turn.text}`, Math.floor(left * 0.6)) : clip(`User: ${turn.text}`, left - 1);
    picked.push({ index: turn.index, line });
    left -= estimateTokens(line) + 1;
  }
  return [header, memoryLine, ...picked.sort((a, b) => a.index - b.index).map((p) => p.line)].filter(Boolean).join('\n');
}

const FOLLOW_UP_RE = /^(and|also|what about|how about|same for|but|so what)\b/i;

/**
 * A search phrase that stands on its own: a follow-up ("and what about probation?") is searched
 * together with the question it continues. Any other question is searched as written.
 */
export function standaloneSearchQuery(query, messages = []) {
  if (!FOLLOW_UP_RE.test(String(query || '').trim())) return query;
  const last = (Array.isArray(messages) ? messages : []).filter((m) => m?.role === 'user').map(textOf).filter(Boolean).pop();
  return last ? `${clip(last, 60)} ${query}` : query;
}
