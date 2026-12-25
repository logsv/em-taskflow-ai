import fs from 'fs';
import { Langfuse } from 'langfuse';
import { CallbackHandler as LangfuseCallbackHandler } from 'langfuse-langchain';
import { trace as otelTrace, context as otelContext } from '@opentelemetry/api';
import { info, warn, maskSecrets, requestContext, runWithRequestContext } from './logger.js';
import { swallow, recordHandledError } from '../core/safe.js';
import { usedPrompt } from '../agent/prompts.js';

let langfuseClientInstance = null;

/** Langfuse stores full prompts and answers; credentials are masked before they leave the process. */
const mask = ({ data }) => maskSecrets(data);

/**
 * Auto-detects if execution is running inside a Docker container environment.
 * @returns {boolean}
 */
export function isDockerEnvironment() {
  try {
    return fs.existsSync('/.dockerenv');
  } catch (_err) {
    return false;
  }
}

/**
 * Resolves the appropriate Langfuse Base URL based on environment variables
 * and execution context (Docker bridge network vs Host machine loopback).
 * @returns {string}
 */
export function resolveLangfuseBaseUrl() {
  const inDocker = isDockerEnvironment();
  let baseUrl = process.env.LANGFUSE_HOST || (inDocker ? 'http://langfuse:3000' : 'http://localhost:3001');
  if (inDocker && baseUrl.includes('localhost')) {
    baseUrl = 'http://langfuse:3000';
  }
  return baseUrl;
}

// Langfuse reachability. Langfuse runs only under the optional `observability` compose profile,
// so keys can be set while the host is absent. The SDK prints every failed flush to the console
// as a raw stack trace, so we probe the host and skip tracing/flushing while it is unreachable.
const LANGFUSE_HEALTH_RECHECK_MS = 60_000;
const LANGFUSE_HEALTH_TIMEOUT_MS = 2_000;
const langfuseHealth = { baseUrl: null, reachable: null, checkedAt: 0, inFlight: null };

/** Test hook: forget the cached reachability state. */
export function resetLangfuseHealth() {
  langfuseHealth.baseUrl = null;
  langfuseHealth.reachable = null;
  langfuseHealth.checkedAt = 0;
  langfuseHealth.inFlight = null;
}

/**
 * Probes `<baseUrl>/api/public/health` (cached for 60s, one probe in flight at a time).
 * Logs one structured warning when Langfuse becomes unreachable and one info when it is back.
 * Never rejects.
 * @returns {Promise<boolean>}
 */
export function checkLangfuseReachable() {
  const baseUrl = resolveLangfuseBaseUrl();
  if (langfuseHealth.baseUrl !== baseUrl) {
    resetLangfuseHealth();
    langfuseHealth.baseUrl = baseUrl;
  }
  const fresh = Date.now() - langfuseHealth.checkedAt < LANGFUSE_HEALTH_RECHECK_MS;
  if (langfuseHealth.reachable !== null && fresh) {
    return Promise.resolve(langfuseHealth.reachable);
  }
  if (langfuseHealth.inFlight) {
    return langfuseHealth.inFlight;
  }
  const probe = (async () => {
    let reachable = false;
    let failure = null;
    try {
      const res = await fetch(`${baseUrl}/api/public/health`, { signal: AbortSignal.timeout(LANGFUSE_HEALTH_TIMEOUT_MS) });
      reachable = res.ok;
      if (!reachable) failure = new Error(`HTTP ${res.status}`);
    } catch (err) {
      failure = err;
    }
    const previous = langfuseHealth.reachable;
    if (langfuseHealth.baseUrl === baseUrl) {
      langfuseHealth.reachable = reachable;
      langfuseHealth.checkedAt = Date.now();
    }
    if (!reachable && previous !== false) {
      recordHandledError('utils.tracer.langfuseHealth', failure);
      warn(
        { module: 'tracer', action: 'langfuseUnreachable', baseUrl, err: failure?.cause?.message || failure?.message },
        'Langfuse is unreachable; tracing is paused until it responds (start it with `docker compose --profile observability up -d` or unset LANGFUSE_PUBLIC_KEY)',
      );
    } else if (reachable && previous === false) {
      info({ module: 'tracer', action: 'langfuseReachable', baseUrl }, 'Langfuse is reachable again; tracing resumed');
    }
    return reachable;
  })();
  langfuseHealth.inFlight = probe;
  probe.finally(() => {
    if (langfuseHealth.inFlight === probe) langfuseHealth.inFlight = null;
  });
  return probe;
}

/**
 * True when the last probe found Langfuse unreachable. Starts a background re-probe when the
 * cached state is unknown or stale, so tracing resumes once Langfuse comes up.
 * @returns {boolean}
 */
function isLangfuseUnavailable() {
  checkLangfuseReachable();
  return langfuseHealth.reachable === false;
}

/**
 * Flushes tracer callbacks only when Langfuse is reachable, so an absent Langfuse never makes
 * the SDK print network stack traces. Never rejects.
 * @param {Array|undefined} callbacks
 * @returns {Promise<boolean>} whether a flush was started
 */
export async function flushTracerCallbacks(callbacks) {
  if (!Array.isArray(callbacks) || callbacks.length === 0) {
    return false;
  }
  if (!(await checkLangfuseReachable())) {
    return false;
  }
  for (const cb of callbacks) {
    if (typeof cb.flushAsync === 'function') {
      cb.flushAsync().catch(swallow('utils.tracer.flushTracerCallbacks'));
    }
  }
  return true;
}

/**
 * Returns a singleton instance of the native Langfuse JS SDK client if configured and reachable.
 * @returns {Langfuse|null}
 */
export function getLangfuseClient() {
  if (!process.env.LANGFUSE_PUBLIC_KEY || isLangfuseUnavailable()) {
    return null;
  }
  if (!langfuseClientInstance) {
    const baseUrl = resolveLangfuseBaseUrl();
    langfuseClientInstance = new Langfuse({
      publicKey: process.env.LANGFUSE_PUBLIC_KEY,
      secretKey: process.env.LANGFUSE_SECRET_KEY,
      baseUrl,
      mask,
    });
  }
  return langfuseClientInstance;
}

/** Adds the prompt's name and fingerprint to every LangChain model call it records. */
class PromptAwareCallbackHandler extends LangfuseCallbackHandler {
  handleChatModelStart(llm, messages, runId, parentRunId, extraParams, tags, metadata, name) {
    return super.handleChatModelStart(llm, messages, runId, parentRunId, extraParams, tags, { ...metadata, ...usedPrompt(messages?.[0]) }, name);
  }
}

/**
 * Creates an End-to-End Root Request Trace across Langfuse
 * and returns the root trace alongside bound LangChain CallbackHandlers.
 * 
 * @param {Object} options Options containing name, query, sessionId, userId, tags, metadata
 * @returns {Object} { trace, callbacks }
 */
export function createEndToEndTrace(options = {}) {
  const client = getLangfuseClient();
  let trace = null;
  let callbacks = undefined;

  const sessionId = options.sessionId || options.threadId || (options.options && options.options.threadId) || undefined;
  const userId = options.userId || 'anonymous';
  const queryStr = typeof options.query === 'string' ? options.query : (options.input ? JSON.stringify(options.input) : '');

  // Initialize Langfuse Root Trace
  if (client) {
    try {
      trace = client.trace({
        name: options.name || `Chat Request: "${queryStr.slice(0, 40)}"`,
        sessionId: sessionId ? String(sessionId) : undefined,
        userId,
        tags: options.tags || ['em-taskflow', 'end-to-end'],
        input: options.query ? { query: options.query } : options.input,
        metadata: { requestId: requestContext.getStore()?.requestId, ...options.metadata },
      });

      const handler = new PromptAwareCallbackHandler({ root: trace });
      callbacks = [handler];
      options.trace = trace;
      options.tracerCallbacks = callbacks;
    } catch (err) {
      warn({ module: 'tracer', action: 'createTraceFallback', err }, 'Non-blocking Langfuse trace creation warning');
    }
  }

  return { trace, callbacks };
}

/**
 * Safely creates a child span on a parent trace or span for Langfuse.
 * Returns a dummy span object if tracing is inactive to ensure calling code remains clean.
 * 
 * @param {Object|null} parent Trace or Span object
 * @param {string} name Span name
 * @param {Object} [input] Input metadata
 * @returns {Object} Span controller with .end({ output, metadata }) method
 */
export function createSpan(parent, name, input = {}) {
  let langfuseSpan = null;

  if (parent && typeof parent.span === 'function') {
    try {
      langfuseSpan = parent.span({ name, input });
    } catch (_err) { recordHandledError('utils.tracer.createSpan', _err); }
  }

  return {
    span: langfuseSpan,
    end: (data = {}) => {
      try {
        if (langfuseSpan && typeof langfuseSpan.end === 'function') {
          langfuseSpan.end({ output: data.output, metadata: data.metadata });
        }
      } catch (_err) { recordHandledError('utils.tracer.createSpan', _err); }
    },
  };
}

const errorFields = (err) => (err ? { level: 'ERROR', statusMessage: String(maskSecrets(err.message || String(err))) } : {});

/** Starts an observation inside the current step, or directly on the trace. Never throws. */
function startObservation(describe, args) {
  try {
    const { type = 'span', outcome = (output) => ({ output }), ...body } = describe(...args);
    // A model call outside a request (e.g. a background summary) becomes a trace of its own.
    const { step, trace } = requestContext.getStore() || {};
    const parent = step || trace || (type === 'generation' ? getLangfuseClient() : null);
    const observation = parent?.[type](body);
    const end = (result, err) => {
      try {
        const { error = err, ...fields } = err ? {} : outcome(result);
        observation?.end({ ...fields, ...errorFields(error) });
      } catch (e) { recordHandledError('utils.tracer.traced', e); }
    };
    return { observation, end };
  } catch (e) {
    recordHandledError('utils.tracer.traced', e);
    return { observation: null, end: () => {} };
  }
}

/**
 * Decorator: records each call of `fn` (input, output, time, error) on the current request's trace.
 * Decorated functions that `fn` calls are recorded inside it.
 * @param {(...args) => { name: string, input?: any, type?: 'span'|'generation', outcome?: (result) => { output?: any, usage?: object, error?: Error } }} describe
 * @param {Function} fn
 */
export function traced(describe, fn) {
  return async (...args) => {
    const { observation, end } = startObservation(describe, args);
    try {
      const result = await (observation ? runWithRequestContext({ step: observation }, () => fn(...args)) : fn(...args));
      end(result);
      return result;
    } catch (err) {
      end(null, err);
      throw err;
    }
  };
}

/**
 * Runs one chat request inside its own trace, so everything `traced` in it is recorded there.
 * The response's meta gets the trace ID; a failure is marked on the trace and rethrown.
 */
export async function tracedRequest(query, options, fn) {
  const { trace, callbacks } = createEndToEndTrace({
    name: `Chat Request: "${(query || '').slice(0, 40)}"`,
    query,
    sessionId: options.sessionId || options.threadId || 'default_session',
    userId: options.userId || undefined,
    tags: options.tags || ['em-taskflow', 'chat-api'],
  });
  if (!trace) return fn();
  Object.assign(options, { trace, tracerCallbacks: callbacks });
  try {
    const response = await runWithRequestContext({ trace, step: null }, fn);
    return { ...response, meta: { ...response.meta, traceId: trace.id } };
  } catch (err) {
    try {
      trace.update({ output: { error: errorFields(err).statusMessage, code: err?.code } });
      trace.event({ name: 'request_failed', ...errorFields(err) });
    } catch (e) { recordHandledError('utils.tracer.tracedRequest', e); }
    throw err;
  } finally {
    flushTracerCallbacks(callbacks).catch(swallow('utils.tracer.tracedRequest'));
  }
}

/** Sends what is still queued, at shutdown. Waits at most 3 seconds and never rejects. */
export async function flushTraces() {
  if (!langfuseClientInstance) return;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 3000); });
  await Promise.race([langfuseClientInstance.shutdownAsync(), timeout]).catch(swallow('utils.tracer.flushTraces'));
  clearTimeout(timer);
}

/**
 * Centralized tracer callback factory for LangChain and LangGraph telemetry.
 * 
 * @param {Object} options Options containing sessionId, threadId, userId, tags, trace, or cached tracerCallbacks
 * @returns {Array|undefined} Array of tracer callbacks or undefined if none configured
 */
export function getTracerCallbacks(options = {}) {
  if (options.tracerCallbacks) {
    return options.tracerCallbacks;
  }
  if (options.trace) {
    try {
      const handler = new PromptAwareCallbackHandler({ root: options.trace });
      const res = [handler];
      options.tracerCallbacks = res;
      return res;
    } catch (_err) { recordHandledError('utils.tracer.getTracerCallbacks', _err); }
  }

  const callbacks = [];
  try {
    const langfuseKey = process.env.LANGFUSE_PUBLIC_KEY;
    if (langfuseKey && !isLangfuseUnavailable()) {
      const baseUrl = resolveLangfuseBaseUrl();
      const sessionId = options.sessionId || options.threadId || (options.options && options.options.threadId) || undefined;
      callbacks.push(new PromptAwareCallbackHandler({
        publicKey: process.env.LANGFUSE_PUBLIC_KEY,
        secretKey: process.env.LANGFUSE_SECRET_KEY,
        baseUrl,
        mask,
        sessionId: sessionId ? String(sessionId) : undefined,
        userId: options.userId || 'anonymous',
        tags: options.tags || ['em-taskflow'],
      }));
    }
  } catch (err) {
    warn({ module: 'tracer', action: 'getTracerCallbacksFallback', err }, 'Non-blocking tracer initialization warning');
  }
  const res = callbacks.length > 0 ? callbacks : undefined;
  options.tracerCallbacks = res;
  return res;
}

/**
 * Safely attaches evaluation metric scores to live trace spans in langfuse_db.
 * @param {Object} options { traceId, name, value, comment }
 * @returns {boolean} Success status
 */
export function scoreTrace(options = {}) {
  const client = getLangfuseClient();
  if (!client || !options.traceId || !options.name) {
    return false;
  }
  try {
    client.score({
      traceId: options.traceId,
      name: options.name,
      value: options.value ?? 1,
      comment: options.comment || 'Evaluation framework metric score',
    });
    return true;
  } catch (err) {
    warn({ module: 'tracer', action: 'scoreTraceFallback', err }, 'Non-blocking trace score warning');
    return false;
  }
}

