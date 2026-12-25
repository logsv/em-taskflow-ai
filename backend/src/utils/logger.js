import { AsyncLocalStorage } from 'node:async_hooks';
import pino from 'pino';
import { loadDotenv } from '../core/dotenvLoad.js';

// This module is evaluated before the entry points call loadDotenv(), so AXIOM_* must be read here.
loadDotenv();

// Fields that must not leave the machine: client IPs and credentials.
const PRIVATE_KEYS = /^(ip|remoteAddress|auth|(access|refresh|id|bot)?[-_]?token)$|authorization|cookie|password|secret|api[-_]?key/i;

// Credentials written inside free text: Authorization values and well-known token formats.
const SECRET_TEXT = /\b(Bearer)\s+[\w.~+/-]{16,}=*|\b(?:xa[ap]t|xox[abeprs]|gh[pousr]|github_pat|ntn|secret|sk|pk)[-_](?=[\w-]*\d)[\w-]{20,}/g;

/**
 * What the current request is, for everything that runs inside it: { requestId, trace }.
 * Log lines carry its request and trace ID; tracer.js attaches spans to its trace.
 */
export const requestContext = new AsyncLocalStorage();

/** Run `fn` with `values` added to the current request context. */
export function runWithRequestContext(values, fn) {
  return requestContext.run({ ...requestContext.getStore(), ...values }, fn);
}

function maskSecretText(text) {
  return text.replace(SECRET_TEXT, (match, scheme) => (scheme ? `${scheme} ***` : '***'));
}

/** Copy of a value with credentials masked, by field name and by token format. */
export function maskSecrets(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value), (key, v) => {
    if (PRIVATE_KEYS.test(key)) return '***';
    return typeof v === 'string' ? maskSecretText(v) : v;
  });
}

/** Drop the query string of every URL or path in a text (it can carry OAuth codes and search text). */
function stripQueryStrings(text) {
  return text.replace(/[^\s"'<>]+/g, (token) => {
    const slash = token.indexOf('/');
    const query = slash === -1 ? -1 : token.indexOf('?', slash);
    return query === -1 ? token : token.slice(0, query);
  });
}

/** Copy of a serialized log line that may leave the machine: no client IPs, credentials or query strings. */
export function redactLogLine(line) {
  const redacted = JSON.parse(line, (key, value) => {
    if (PRIVATE_KEYS.test(key)) return undefined;
    // Axios errors carry the whole request, including its headers and body.
    if (key === 'config' && value?.headers) return { method: value.method, url: value.url };
    return typeof value === 'string' ? maskSecretText(stripQueryStrings(value)) : value;
  });
  return `${JSON.stringify(redacted)}\n`;
}

/**
 * Stream that ships redacted log lines to Axiom from a worker thread, or null when AXIOM_TOKEN and
 * AXIOM_DATASET are not both set. Failures go to stderr and never reach the code that is logging.
 */
export function createAxiomStream(env = process.env, createTransport = pino.transport) {
  if (env.NODE_ENV === 'test' && createTransport === pino.transport) return null;
  if (!env.AXIOM_TOKEN || !env.AXIOM_DATASET) return null;

  let stopped = false;
  const stop = (err) => {
    if (stopped) return;
    stopped = true;
    process.stderr.write(`${JSON.stringify({ level: 40, module: 'logger', msg: 'Axiom log shipping stopped', err: err.message })}\n`);
  };

  try {
    const transport = createTransport({
      target: '@axiomhq/pino',
      options: {
        token: env.AXIOM_TOKEN,
        dataset: env.AXIOM_DATASET,
        ...(env.AXIOM_EDGE ? { edge: env.AXIOM_EDGE } : {}),
      },
    });
    transport.on('error', stop);
    return {
      write(line) {
        if (stopped) return;
        try {
          transport.write(redactLogLine(line));
        } catch (err) {
          stop(err);
        }
      },
    };
  } catch (err) {
    stop(err);
    return null;
  }
}

const level = process.env.LOG_LEVEL || 'info';
const axiomStream = createAxiomStream();

const pinoLogger = pino(
  {
    level,
    timestamp: pino.stdTimeFunctions.isoTime,
    base: { service: 'em-taskflow-backend' },
    mixin() {
      const { requestId, trace } = requestContext.getStore() || {};
      return { ...(requestId ? { requestId } : {}), ...(trace?.id ? { traceId: trace.id } : {}) };
    },
  },
  axiomStream
    ? pino.multistream([{ level, stream: pino.destination(1) }, { level, stream: axiomStream }])
    : pino.destination(1),
);

function normalizeArgs(first, second) {
  if (first instanceof Error) {
    return [{ err: { message: first.message, stack: first.stack, name: first.name }, ...(typeof second === 'object' && second !== null ? second : {}) }, first.message];
  }
  if (typeof first === 'object' && first !== null) {
    const msg = typeof second === 'string' ? second : (first.message || first.msg || '');
    return [first, msg];
  }
  if (typeof first === 'string') {
    if (typeof second === 'object' && second !== null) {
      return [second, first];
    }
    return [{}, first];
  }
  return [{}, String(first ?? '')];
}

function info(message, meta = {}) {
  const [ctx, msg] = normalizeArgs(message, meta);
  pinoLogger.info(ctx, msg);
}

function log(message, meta = {}) {
  info(message, meta);
}

function error(message, meta = {}) {
  const [ctx, msg] = normalizeArgs(message, meta);
  pinoLogger.error(ctx, msg);

}

function warn(message, meta = {}) {
  const [ctx, msg] = normalizeArgs(message, meta);
  pinoLogger.warn(ctx, msg);
}

function debug(message, meta = {}) {
  const [ctx, msg] = normalizeArgs(message, meta);
  pinoLogger.debug(ctx, msg);
}

/**
 * Express HTTP Request logging middleware emitting structured JSON logs.
 */
function httpRequestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - start;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
    const logFn = level === 'error' ? error : level === 'warn' ? warn : info;
    logFn({
      module: 'http',
      method: req.method,
      url: req.originalUrl || req.url,
      statusCode: res.statusCode,
      durationMs,
      ip: req.ip || req.socket?.remoteAddress,
    }, `${req.method} ${req.originalUrl || req.url} ${res.statusCode} (${durationMs}ms)`);
  });
  next();
}

export { log, info, error, warn, debug, pinoLogger as logger, httpRequestLogger };
export default pinoLogger;

