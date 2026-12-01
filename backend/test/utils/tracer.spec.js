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
} from '../../src/utils/tracer.js';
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

    it('returns no flush for empty callbacks without probing', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch');
      expect(await flushTracerCallbacks(undefined)).toBe(false);
      expect(fetchStub.called).toBeFalse();
    });
  });
});
