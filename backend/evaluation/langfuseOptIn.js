/**
 * Evaluations stay out of Langfuse: their results are in reports/evaluations. LANGFUSE_EVALS=true sends
 * them, labelled as environment `evaluation`. Call before the first model call, after .env is loaded.
 * @returns {boolean} Whether this run may send to Langfuse.
 */
export function applyLangfuseOptIn(env = process.env) {
  if (env.LANGFUSE_EVALS === 'true') {
    env.LANGFUSE_TRACING_ENVIRONMENT = 'evaluation';
    return Boolean(env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY);
  }
  env.LANGFUSE_PUBLIC_KEY = '';
  env.LANGFUSE_SECRET_KEY = '';
  return false;
}
