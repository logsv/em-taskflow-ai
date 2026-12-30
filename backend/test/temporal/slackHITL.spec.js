import { WorkflowNotFoundError } from '@temporalio/client';
import settingsService from '../../src/services/settingsService.js';
import express from 'express';
import supertest from 'supertest';
import axios from 'axios';
import { postSlackMessageActivity } from '../../src/temporal/activities.js';
import {
  startSlackPostHITLWorkflow,
  setTemporalClientForTests,
  signalSlackPostApproval,
} from '../../src/temporal/client.js';
import adminRoutes from '../../src/routes/admin/index.js';

describe('Temporal Human-in-the-Loop (HITL) Slack Post Specs', () => {
  let app;
  let request;
  let originalPost;

  beforeEach(() => {
    originalPost = axios.post;
    app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    request = supertest(app);
  });

  afterEach(() => {
    axios.post = originalPost;
  });

  describe('1. postSlackMessageActivity', () => {
    it('should simulate Slack post when token is unconfigured', async () => {
      const res = await postSlackMessageActivity({
        channel: '#engineering-retro',
        message: 'Sprint action items',
        approver: 'Alex (EM)',
        bot_token: '',
      });

      expect(res.success).toBe(true);
      expect(res.status).toBe('SIMULATED');
      expect(res.channel).toBe('#engineering-retro');
      expect(res.ts).toBeDefined();
    });

    it('should execute live post via axios when token is configured', async () => {
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-test-valid-bot-token' } } });
      axios.post = jasmine.createSpy('axios.post').and.returnValue(
        Promise.resolve({
          data: {
            ok: true,
            channel: 'C0123456',
            ts: '1700000099.000100',
          },
        })
      );

      const res = await postSlackMessageActivity({
        channel: '#engineering-retro',
        message: 'Action Item: Fix CI flakiness',
        approver: 'Sarah Chen',
      });

      expect(res.success).toBe(true);
      expect(res.status).toBe('SUCCESS');
      expect(res.ts).toBe('1700000099.000100');
      expect(res.approver).toBe('Sarah Chen');
    });

    it('should handle Slack API error gracefully in activity', async () => {
      spyOn(settingsService, 'getCachedSettings').and.returnValue({ mcp: { slack: { botToken: 'xoxb-test-token' } } });
      axios.post = jasmine.createSpy('axios.post').and.returnValue(
        Promise.resolve({
          data: {
            ok: false,
            error: 'channel_not_found',
          },
        })
      );

      const res = await postSlackMessageActivity({
        channel: '#non-existent-channel',
        message: 'Test Message',
      });

      expect(res.success).toBe(false);
      expect(res.status).toBe('FAILED');
      expect(res.error).toBe('channel_not_found');
    });
  });

  let signals;
  let signalError;
  beforeEach(() => {
    signals = [];
    signalError = null;
    setTemporalClientForTests({ workflow: {
      getHandle: (id) => ({ signal: async (name, payload) => { if (signalError) throw signalError; signals.push([id, name, payload]); } }),
      start: async (_type, { workflowId }) => ({ workflowId, firstExecutionRunId: 'run-1' }),
    } });
  });
  afterEach(() => setTemporalClientForTests(null));

  describe('2. Temporal Client HITL Methods', () => {
    it('startSlackPostHITLWorkflow should return a PENDING_HUMAN_APPROVAL handle', async () => {
      const res = await startSlackPostHITLWorkflow({
        channel: '#engineering-retro',
        message: 'Draft Retrospective Plan',
        sprintName: 'Sprint 42',
      });

      expect(res.status).toBe('PENDING_HUMAN_APPROVAL');
      expect(res.workflowId).toContain('slack-post-hitl-');
      expect(res.channel).toBe('#engineering-retro');
      expect(res.message).toBe('Draft Retrospective Plan');
    });

    it('delivers an approval with the edited text and channel', async () => {
      const res = await signalSlackPostApproval('risk-nudge-1', { approved: true, approver: 'Sarah Chen (EM)', modifiedMessage: 'Hi', targetChannel: '#announcements' });
      expect(res).toEqual({ workflowId: 'risk-nudge-1', signalSent: true, approved: true });
      expect(signals).toEqual([['risk-nudge-1', 'approveSlackPost', { approver: 'Sarah Chen (EM)', modifiedMessage: 'Hi', targetChannel: '#announcements' }]]);
    });

    it('delivers a rejection', async () => {
      const res = await signalSlackPostApproval('risk-nudge-1', { approved: false, approver: 'Alex Williams', reason: 'Not now' });
      expect(res).toEqual({ workflowId: 'risk-nudge-1', signalSent: true, approved: false });
      expect(signals).toEqual([['risk-nudge-1', 'rejectSlackPost', { rejectedBy: 'Alex Williams', reason: 'Not now' }]]);
    });
  });

  describe('3. Admin Express Temporal HITL Endpoints', () => {
    it('POST /api/admin/temporal/slack-post/request should initiate draft post', async () => {
      const res = await request
        .post('/api/admin/temporal/slack-post/request')
        .send({
          message: 'Draft Retrospective Action Plan',
          channel: '#engineering-retro',
          sprintName: 'Sprint 42',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.workflowId).toBeDefined();
      expect(res.body.status).toBe('PENDING_HUMAN_APPROVAL');
    });

    it('POST /api/admin/temporal/slack-post/request should validate message presence', async () => {
      const res = await request
        .post('/api/admin/temporal/slack-post/request')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('message parameter is required');
    });

    it('POST /api/admin/temporal/slack-post/approve should send approval signal', async () => {
      const res = await request
        .post('/api/admin/temporal/slack-post/approve')
        .send({
          workflowId: 'slack-post-hitl-12345',
          approver: 'Alex Williams (Lead)',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.approved).toBe(true);
      expect(res.body.workflowId).toBe('slack-post-hitl-12345');
    });

    it('POST /api/admin/temporal/slack-post/reject should send rejection signal', async () => {
      const res = await request
        .post('/api/admin/temporal/slack-post/reject')
        .send({
          workflowId: 'slack-post-hitl-12345',
          approver: 'Alex Williams (Lead)',
          reason: 'Needs discussion first',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.approved).toBe(false);
      expect(res.body.reason).toBe('Needs discussion first');
    });

    it('never reports a decision as delivered when it was not', async () => {
      const approve = () => request.post('/api/admin/temporal/slack-post/approve').send({ workflowId: 'risk-nudge-1' });
      signalError = new WorkflowNotFoundError('workflow execution already completed', 'risk-nudge-1', undefined);
      expect((await approve()).status).toBe(409);
      signalError = new Error('deadline exceeded');
      expect((await approve()).body).toEqual(jasmine.objectContaining({ code: 'DEPENDENCY_UNAVAILABLE', error: jasmine.stringContaining('not known') }));
      setTemporalClientForTests(null);
      const offline = await approve();
      expect(offline.status).toBe(503);
      expect(offline.body.success).toBeUndefined();
    });

    it('GET /api/admin/temporal/slack-post/status should validate workflowId', async () => {
      const res = await request
        .get('/api/admin/temporal/slack-post/status');

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('workflowId query parameter is required');
    });
  });
});
