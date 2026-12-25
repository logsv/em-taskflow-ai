import sinon from 'sinon';
import { FeedbackApplicationService } from '../../src/application/feedback/FeedbackApplicationService.js';
import { resetLangfuseHealth } from '../../src/utils/tracer.js';

describe('FeedbackApplicationService', () => {
  let sandbox;

  let originalKey;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    originalKey = process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_PUBLIC_KEY;
  });

  afterEach(() => {
    sandbox.restore();
    if (originalKey !== undefined) {
      process.env.LANGFUSE_PUBLIC_KEY = originalKey;
    } else {
      delete process.env.LANGFUSE_PUBLIC_KEY;
    }
  });

  it('stores feedback with session-aware defaults and returns the normalized payload', async () => {
    const dbService = {
      createFeedback: jasmine.createSpy('createFeedback').and.resolveTo({
        id: 'fb_123',
      }),
    };
    const service = new FeedbackApplicationService({ dbService });

    const result = await service.submitFeedback({
      payload: {
        messageId: 42,
        score: 'thumbs_up',
        comment: 'Useful answer',
      },
      sessionContext: {
        sessionId: 'sess_123',
        threadId: 'th_123',
      },
      requestId: 'req_feedback',
    });

    expect(dbService.createFeedback).toHaveBeenCalledWith({
      sessionId: 'sess_123',
      threadId: 'th_123',
      messageId: 42,
      traceId: null,
      score: 'thumbs_up',
      comment: 'Useful answer',
      metadata: {
        requestId: 'req_feedback',
      },
    });
    expect(result).toEqual({
      status: 'success',
      feedbackId: 'fb_123',
      requestId: 'req_feedback',
    });
  });

  it('prefers explicit thread and trace values when provided', async () => {
    const dbService = {
      createFeedback: jasmine.createSpy('createFeedback').and.resolveTo({
        id: 'fb_999',
      }),
    };
    const service = new FeedbackApplicationService({ dbService });

    await service.submitFeedback({
      payload: {
        threadId: 'th_explicit',
        traceId: 'trace_123',
        score: 'thumbs_down',
      },
      sessionContext: {
        sessionId: 'sess_456',
        threadId: 'th_session',
      },
      requestId: 'req_feedback_2',
    });

    expect(dbService.createFeedback).toHaveBeenCalledWith({
      sessionId: 'sess_456',
      threadId: 'th_explicit',
      messageId: null,
      traceId: 'trace_123',
      score: 'thumbs_down',
      comment: null,
      metadata: {
        requestId: 'req_feedback_2',
      },
    });
  });

  it('handles feedback submission cleanly when traceId is present', async () => {
    const dbService = {
      createFeedback: () => ({ id: 'fb_123' }),
    };
    const service = new FeedbackApplicationService({ dbService });

    const res = await service.submitFeedback({
      payload: {
        traceId: 'trace_abc',
        score: 'thumbs_up',
        comment: 'Nice!',
      },
    });

    expect(res.status).toBe('success');
    expect(res.feedbackId).toBe('fb_123');
  });

  describe('Langfuse score export', () => {
    let originalSecret;
    let originalHost;

    beforeEach(() => {
      originalSecret = process.env.LANGFUSE_SECRET_KEY;
      originalHost = process.env.LANGFUSE_HOST;
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
      process.env.LANGFUSE_SECRET_KEY = 'sk-test';
      process.env.LANGFUSE_HOST = 'http://langfuse:3000';
      resetLangfuseHealth();
    });

    afterEach(() => {
      resetLangfuseHealth();
      for (const [key, value] of [['LANGFUSE_SECRET_KEY', originalSecret], ['LANGFUSE_HOST', originalHost]]) {
        if (value !== undefined) process.env[key] = value;
        else delete process.env[key];
      }
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    const ingestionCalls = (fetchStub) => fetchStub.getCalls().filter((c) => String(c.args[0]).includes('/api/public/ingestion'));

    it('skips the Langfuse export and still succeeds when Langfuse is unreachable', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').rejects(
        Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND langfuse') }),
      );
      const service = new FeedbackApplicationService({ dbService: { createFeedback: () => ({ id: 'fb_1' }) } });

      const res = await service.submitFeedback({ payload: { traceId: 'trace_x', score: 'thumbs_up' } });
      await settle();

      expect(res.status).toBe('success');
      expect(fetchStub.calledWith('http://langfuse:3000/api/public/health')).toBeTrue();
      expect(ingestionCalls(fetchStub).length).toBe(0);
    });

    it('exports the score to Langfuse when it is reachable', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async () => new Response('{}', { status: 200 }));
      const service = new FeedbackApplicationService({ dbService: { createFeedback: () => ({ id: 'fb_2' }) } });

      await service.submitFeedback({ payload: { traceId: 'trace_y', score: 'thumbs_down' } });
      await settle();

      expect(ingestionCalls(fetchStub).length).toBeGreaterThan(0);
    });

    it('does not create a trace for feedback on an answer that has none', async () => {
      const fetchStub = sandbox.stub(globalThis, 'fetch').callsFake(async () => new Response('{}', { status: 200 }));
      const service = new FeedbackApplicationService({ dbService: { createFeedback: () => ({ id: 'fb_3' }) } });

      const res = await service.submitFeedback({ payload: { threadId: 'th_1', score: 'thumbs_up' } });
      await settle();

      expect(res.feedbackId).toBe('fb_3');
      expect(ingestionCalls(fetchStub).length).toBe(0);
    });
  });
});
