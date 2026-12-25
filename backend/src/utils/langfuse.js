/**
 * The Langfuse SDK behind the small interface tracer.js uses: a trace is its root observation, and
 * every observation can start others with span(), generation() and event().
 */
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, RandomIdGenerator } from '@opentelemetry/sdk-trace-base';
import { LangfuseClient } from '@langfuse/client';
import { CallbackHandler } from '@langfuse/langchain';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { propagateAttributes, setLangfuseTracerProvider, startObservation } from '@langfuse/tracing';
import { maskSecrets } from './logger.js';
import { recordHandledError, swallow } from '../core/safe.js';
import { usedPrompt } from '../agent/prompts.js';

const EMAIL = /[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g;
// "password=..." and the like, typed into a message.
const LABELLED_SECRET = /\b(password|passwd|pwd|secret|token|api[ _-]?key)(\s*[=:]\s*)[^\s"',;]+/gi;

function maskText(value) {
  if (typeof value === 'string') return value.replace(EMAIL, '[email]').replace(LABELLED_SECRET, '$1$2***');
  if (Array.isArray(value)) return value.map(maskText);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [maskText(key), maskText(v)]));
  }
  return value;
}

function parseJson(text) {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return null;
  }
}

/** Copy of a span attribute with credentials and email addresses masked. Objects arrive as JSON text. */
export function maskAttribute(name, value) {
  const parsed = typeof value === 'string' && /^\s*[[{"]/.test(value) ? parseJson(value) : null;
  const field = name.split('.').pop();
  const masked = maskText(maskSecrets({ [field]: parsed ? parsed.json : value }))[field];
  return parsed ? JSON.stringify(masked) : masked;
}

/** Masks everything a span carries before it is queued. A span that cannot be masked is not sent. */
class MaskingSpanProcessor extends LangfuseSpanProcessor {
  onEnd(span) {
    try {
      span.name = maskAttribute('name', span.name);
      if (span.status.message) span.status.message = maskAttribute('message', span.status.message);
      for (const [name, value] of Object.entries(span.attributes)) span.attributes[name] = maskAttribute(name, value);
    } catch (err) {
      recordHandledError('utils.langfuse.mask', err);
      return;
    }
    super.onEnd(span);
  }
}

const toAttributes = ({ name: _name, usage, ...fields }) => ({
  ...fields,
  ...(usage ? { usageDetails: { input: usage.input, output: usage.output } } : {}),
});

/** One observation. `id` is its trace's ID, `spanId` its own. */
class Observation {
  constructor(observation, traceAttributes) {
    this.observation = observation;
    this.traceAttributes = traceAttributes;
    this.id = observation.traceId;
    this.spanId = observation.id;
  }

  static start(asType, body, traceAttributes, parentSpanContext) {
    // From the root context: an unrelated active span must not become the parent.
    return context.with(ROOT_CONTEXT, () => propagateAttributes(traceAttributes, () => new Observation(
      startObservation(body.name, toAttributes(body), { asType, parentSpanContext }),
      traceAttributes,
    )));
  }

  child(asType, body) {
    return Observation.start(asType, body, this.traceAttributes, this.spanContext());
  }

  spanContext() { return this.observation.otelSpan.spanContext(); }

  span(body) { return this.child('span', body); }

  generation(body) { return this.child('generation', body); }

  event(body) { return this.child('event', body); }

  update(body) { this.observation.update(toAttributes(body)); }

  end(body) {
    if (body) this.update(body);
    this.observation.end();
  }
}

/** LangGraph's own plumbing: channel writes, branch checks and the start node. */
const isGraphPlumbing = (name) => /^(ChannelWrite|Branch)<|^__start__$/.test(name || '');

/**
 * Records LangChain and LangGraph runs, inside `root` when there is one. Adds the prompt's name and
 * fingerprint to each model call, and leaves LangGraph's plumbing out.
 */
export class TraceCallbackHandler extends CallbackHandler {
  constructor({ root, client, ...traceAttributes }) {
    super(root ? root.traceAttributes : traceAttributes);
    this.root = root;
    this.client = client;
  }

  /** A stand-in for a run that is not recorded: runs inside it attach to `spanContext` instead. */
  passThrough(runId, spanContext) {
    const standIn = { otelSpan: { spanContext: () => spanContext }, traceId: spanContext?.traceId, update: () => standIn, end: () => {} };
    this.runMap.set(runId, standIn);
    return standIn;
  }

  startAndRegisterOtelSpan(params) {
    let { parentRunId } = params;
    if (!parentRunId && this.root) {
      parentRunId = 'root';
      this.passThrough(parentRunId, this.root.spanContext());
    }
    if (isGraphPlumbing(params.runName)) {
      this.traceAttributesMap.set(params.runId, this.traceAttributesMap.get(params.runId) ?? this.traceAttributesMap.get(parentRunId) ?? {});
      return this.passThrough(params.runId, this.runMap.get(parentRunId)?.otelSpan.spanContext());
    }
    return super.startAndRegisterOtelSpan({ ...params, parentRunId });
  }

  async handleChatModelStart(llm, messages, runId, parentRunId, extraParams, tags, metadata, name) {
    return super.handleChatModelStart(llm, messages, runId, parentRunId, extraParams, tags, { ...metadata, ...usedPrompt(messages?.[0]) }, name);
  }

  flushAsync() { return this.client.flushAsync(); }
}

/**
 * A trace's ID ends with its root span's ID, so the Python service, which is only given the trace ID,
 * can attach its steps to the request. The SDK asks for a span's ID first and then its trace's.
 */
function createIdGenerator() {
  const random = new RandomIdGenerator();
  let lastSpanId;
  return {
    generateSpanId: () => { lastSpanId = random.generateSpanId(); return lastSpanId; },
    generateTraceId: () => random.generateSpanId() + lastSpanId,
  };
}

/**
 * Connects the SDK. It gets its own tracer provider, so the optional OpenTelemetry export
 * (OTEL_ENABLED) and Langfuse never see each other's spans.
 */
export function createLangfuse({ publicKey, secretKey, baseUrl }) {
  // Session, user and tags reach each span through the OpenTelemetry context.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  const processor = new MaskingSpanProcessor({ publicKey, secretKey, baseUrl });
  const provider = new BasicTracerProvider({ spanProcessors: [processor], idGenerator: createIdGenerator() });
  setLangfuseTracerProvider(provider);
  const api = new LangfuseClient({ publicKey, secretKey, baseUrl });

  return {
    api,
    provider,
    trace: ({ sessionId, userId, tags, ...body }) => Observation.start('span', body, { traceName: maskAttribute('name', body.name), sessionId, userId, tags }),
    score: ({ comment, ...score }) => api.score.create({ ...score, comment: maskAttribute('comment', comment) }),
    flushAsync: () => Promise.all([processor.forceFlush(), api.flush()]),
    shutdownAsync: () => Promise.all([provider.shutdown(), api.shutdown()]).catch(swallow('utils.langfuse.shutdown')),
  };
}
