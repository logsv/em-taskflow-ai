import sinon from 'sinon';
import {
  isDockerEnvironment,
  resolveLangfuseBaseUrl,
  getTracerCallbacks,
  createEndToEndTrace,
  createSpan,
  checkLangfuseReachable,
  flushTracerCallbacks,
  getLangfuseClient,
  resetLangfuseHealth,
  traced,
  tracedRequest,
  flushTraces,
} from '../../src/utils/tracer.js';
import { runWithRequestContext } from '../../src/utils/logger.js';
import { getCounter, resetMetrics } from '../../src/core/metrics.js';

describe('Tracer Utility', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('should detect docker environment safely', () => {
    const isDocker = isDockerEnvironment();
    expect(typeof isDocker).toBe('boolean');
  });

  it('should resolve langfuse base url based on environment', () => {
    process.env.LANGFUSE_HOST = 'http://custom-langfuse:3000';
    const baseUrl = resolveLangfuseBaseUrl();
    expect(baseUrl).toBe('http://custom-langfuse:3000');
  });

  it('should return undefined callbacks if no keys configured', () => {
    delete process.env.LANGFUSE_PUBLIC_KEY;

    const callbacks = getTracerCallbacks();
    expect(callbacks).toBeUndefined();
  });

  it('should return null trace when LANGFUSE_PUBLIC_KEY is missing', () => {
    delete process.env.LANGFUSE_PUBLIC_KEY;
    const { trace, callbacks } = createEndToEndTrace({ query: 'test query' });
    expect(trace).toBeNull();
    expect(callbacks).toBeUndefined();
  });

  it('should safely handle createSpan on null parent', () => {
    const spanCtrl = createSpan(null, 'Test Span');
    expect(spanCtrl.span).toBeNull();
    expect(() => spanCtrl.end({ output: 'ok' })).not.toThrow();
  });

  describe('when Langfuse keys are set', () => {
    let sandbox;
    let clock;
    const healthContext = { context: 'utils.tracer.langfuseHealth' };
    const dnsFailure = () => Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND langfuse') });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      clock = sandbox.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
      process.env.LANGFUSE_SECRET_KEY = 'sk-test';
      process.env.LANGFUSE_HOST = 'http://langfuse:3000';
      resetLangfuseHealth();
      resetMetrics();
    });

    afterEach(() => {
      sandbox.restore();
      resetLangfuseHealth();
    });

    it('pauses tracing and records the failure once when the host does not resolve', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').rejects(dnsFailure());

      expect(await checkLangfuseReachable()).toBe(false);
      expect(fetchStub.calledOnceWith('http://langfuse:3000/api/public/health')).toBeTrue();
      expect(getTracerCallbacks()).toBeUndefined();
      expect(getLangfuseClient()).toBeNull();
      expect(createEndToEndTrace({ query: 'q' }).trace).toBeNull();

      // Within the recheck window no new probe is made, and a later failed probe is not logged again.
      expect(fetchStub.callCount).toBe(1);
      clock.tick(61_000);
      expect(await checkLangfuseReachable()).toBe(false);
      expect(fetchStub.callCount).toBe(2);
      expect(getCounter('handled_errors_total', healthContext)).toBe(1);
    });

    it('treats a non-2xx health response as unreachable', async () => {
      sandbox.stub(globalThis, 'fetch').resolves({ ok: false, status: 503 });
      expect(await checkLangfuseReachable()).toBe(false);
      expect(getTracerCallbacks()).toBeUndefined();
    });

    it('does not flush tracer callbacks while Langfuse is unreachable', async () => {
      sandbox.stub(globalThis, 'fetch').rejects(dnsFailure());
      const cb = { flushAsync: jasmine.createSpy('flushAsync').and.resolveTo() };

      expect(await flushTracerCallbacks([cb])).toBe(false);
      expect(cb.flushAsync).not.toHaveBeenCalled();
    });

    it('flushes tracer callbacks when Langfuse is reachable', async () => {
      sandbox.stub(globalThis, 'fetch').resolves({ ok: true, status: 200 });
      const cb = { flushAsync: jasmine.createSpy('flushAsync').and.resolveTo() };

      expect(await flushTracerCallbacks([cb])).toBe(true);
      expect(cb.flushAsync).toHaveBeenCalledTimes(1);
    });

    it('resumes tracing after Langfuse comes back', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().rejects(dnsFailure());
      fetchStub.onSecondCall().resolves({ ok: true, status: 200 });

      expect(await checkLangfuseReachable()).toBe(false);
      expect(getTracerCallbacks()).toBeUndefined();

      clock.tick(61_000);
      expect(await checkLangfuseReachable()).toBe(true);
      const callbacks = getTracerCallbacks();
      expect(Array.isArray(callbacks)).toBeTrue();
      expect(callbacks.length).toBe(1);
    });

    it('returns the trace ID with the answer and marks a failed request on its trace', async () => {
      sandbox.stub(globalThis, 'fetch').callsFake(async () => new Response('{}', { status: 200 }));
      const options = {};
      const res = await tracedRequest('q', options, async () => ({ answer: 'a', meta: { executionTime: 1 } }));
      expect(res.meta).toEqual({ executionTime: 1, traceId: options.trace.id });

      const failed = {};
      let event;
      await expectAsync(tracedRequest('q', failed, async () => {
        event = sandbox.spy(failed.trace, 'event');
        throw new Error('model down');
      })).toBeRejectedWithError('model down');
      expect(event.firstCall.args[0]).toEqual({ name: 'request_failed', level: 'ERROR', statusMessage: 'model down' });
    });

    it('sends queued traces at shutdown', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async () => new Response('{}', { status: 200 }));
      getLangfuseClient().trace({ name: 'last one' });
      await flushTraces();
      expect(fetchStub.getCalls().some((c) => String(c.args[0]).includes('/api/public/ingestion'))).toBeTrue();
    });

    it('returns no flush for empty callbacks without probing', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch');
      expect(await flushTracerCallbacks(undefined)).toBe(false);
      expect(fetchStub.called).toBeFalse();
    });
  });

  describe('traced', () => {
    const fakeTrace = () => {
      const ended = [];
      const start = () => ({ end: (data) => ended.push(data) });
      return { ended, span: sinon.spy(start), generation: sinon.spy(start) };
    };

    it('records input and output on the trace of the current request', async () => {
      const trace = fakeTrace();
      const add = traced((a) => ({ name: 'add', input: { a } }), async (a) => a + 1);
      expect(await runWithRequestContext({ trace }, () => add(1))).toBe(2);
      expect(trace.span.firstCall.args[0]).toEqual({ name: 'add', input: { a: 1 } });
      expect(trace.ended).toEqual([{ output: 2 }]);
    });

    it('records the error and rethrows it', async () => {
      const trace = fakeTrace();
      const fail = traced(() => ({ name: 'fail' }), async () => { throw new Error('no data'); });
      await expectAsync(runWithRequestContext({ trace }, fail)).toBeRejectedWithError('no data');
      expect(trace.ended).toEqual([{ level: 'ERROR', statusMessage: 'no data' }]);
    });

    it('records a decorated call inside the step that made it', async () => {
      const inner = traced(() => ({ name: 'mcp_jira_search' }), async () => 'rows');
      const outer = traced(() => ({ name: 'tool_x' }), async () => inner());
      const step = { span: sinon.stub().returns({ end: () => {} }), end: () => {} };
      const trace = { span: sinon.stub().returns(step) };
      await runWithRequestContext({ trace }, outer);
      expect(trace.span.callCount).toBe(1);
      expect(step.span.firstCall.args[0].name).toBe('mcp_jira_search');
    });

    it('runs the function normally without a trace, or when Langfuse throws', async () => {
      const fn = traced(() => ({ name: 'x' }), async () => 'ok');
      expect(await fn()).toBe('ok');
      expect(await runWithRequestContext({ trace: { span: () => { throw new Error('sdk'); } } }, fn)).toBe('ok');
    });
  });

  it('runs a request unchanged when tracing is off', async () => {
    delete process.env.LANGFUSE_PUBLIC_KEY;
    const response = { answer: 'a', meta: { executionTime: 1 } };
    expect(await tracedRequest('q', {}, async () => response)).toBe(response);
  });
});
