/**
 * What an evaluation run costs: model calls, prompt size, time, and the window and memory of the
 * loaded model. Figures come from the gateway's counters and Ollama. One that was not measured is
 * null, never zero.
 */
import { getLlmConfig } from '../../src/config.js';
import { snapshotMetrics } from '../../src/core/metrics.js';
import { resolveOllamaBaseUrl } from '../../src/llm/index.js';

const total = (counter = {}) => Object.values(counter).reduce((sum, n) => sum + n, 0);

/** Gateway totals so far. Take one before and one after a question to get what it used. */
export function modelUsage() {
  const metrics = snapshotMetrics();
  return {
    calls: total(metrics.llm_calls_total),
    promptTokens: total(metrics.llm_prompt_tokens_total),
    completionTokens: total(metrics.llm_completion_tokens_total),
  };
}

const percentile = (sorted, share) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] : null);

/**
 * Totals over the questions that reached the model. The others are answered by rules in a few
 * milliseconds and would hide what a model call costs.
 * @param {Array<{ ms: number, before: ReturnType<typeof modelUsage>, after: ReturnType<typeof modelUsage> }>} questions
 */
export function summariseCost(questions) {
  const used = questions
    .map(({ ms, before, after }) => ({
      ms,
      calls: after.calls - before.calls,
      promptTokens: after.promptTokens - before.promptTokens,
      completionTokens: after.completionTokens - before.completionTokens,
    }))
    .filter((q) => q.calls > 0);
  const sum = (field) => used.reduce((n, q) => n + q[field], 0);
  const calls = sum('calls');
  const measured = used.filter((q) => q.promptTokens > 0);
  const times = used.map((q) => q.ms).sort((a, b) => a - b);
  return {
    questions_with_model: used.length,
    model_calls: calls,
    calls_per_question: used.length ? Math.round((calls / used.length) * 100) / 100 : null,
    avg_prompt_tokens: measured.length ? Math.round(sum('promptTokens') / measured.reduce((n, q) => n + q.calls, 0)) : null,
    // Per question, the average of its calls: the gateway does not keep single calls.
    max_prompt_tokens: measured.length ? Math.max(...measured.map((q) => Math.round(q.promptTokens / q.calls))) : null,
    completion_tokens: measured.length ? sum('completionTokens') : null,
    median_ms: percentile(times, 0.5),
    p95_ms: percentile(times, 0.95),
  };
}

/** The window and memory Ollama gave `model`, or nulls when it is not loaded or Ollama does not answer. */
export async function readLoadedModel(model, fetchFn = fetch) {
  const unknown = { context_window: null, model_memory_mb: null };
  try {
    const base = resolveOllamaBaseUrl(getLlmConfig().providers?.ollama?.baseUrl).replace(/\/$/, '');
    const res = await fetchFn(`${base}/api/ps`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const loaded = (await res.json()).models?.find((m) => m.name === model || m.name === `${model}:latest`);
    if (!loaded) return unknown;
    return { context_window: loaded.context_length ?? null, model_memory_mb: loaded.size ? Math.round(loaded.size / 1048576) : null };
  } catch (err) {
    console.warn(`Loaded model not read: ${err.message}`);
    return unknown;
  }
}
