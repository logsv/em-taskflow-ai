import express from 'express';
import supertest from 'supertest';
import sinon from 'sinon';
import uploadRouter from '../../src/routes/upload.js';
import pythonAIServiceClient from '../../src/pythonAi/client.js';
import sessionApplicationService from '../../src/application/session/SessionApplicationService.js';
import { setTemporalClientForTests } from '../../src/temporal/client.js';
import { fakeTemporalClient } from '../fixtures/fakeTemporalClient.js';

describe('Upload Route (Fast-Path Chat Attachment)', () => {
  let app;
  let request;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/chat/upload', uploadRouter);
    request = supertest(app);

    sinon.stub(sessionApplicationService, 'resolveSession').resolves({
      sessionId: 'sess_test',
      threadId: 'th_test',
      created: false,
      cookieValue: null,
    });
  });

  afterEach(() => {
    sinon.restore();
    setTemporalClientForTests(null);
  });

  it('should return 400 if no file is provided', async () => {
    const res = await request.post('/api/chat/upload');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('No file uploaded');
  });

  it('starts the Temporal extract workflow and returns 202 with its id', async () => {
    const client = fakeTemporalClient();
    setTemporalClientForTests(client);

    const res = await request
      .post('/api/chat/upload')
      .attach('file', Buffer.from('col1,col2\nval1,val2'), 'sample.csv');

    expect(res.status).toBe(202);
    expect(res.body.mode).toBe('temporal');
    expect(res.body.workflowId).toBe(client.started[0].workflowId);
    expect(res.body.filename).toBe('sample.csv');
  });

  it('returns 503 and extracts nothing in the request when Temporal is not running', async () => {
    const extract = sinon.stub(pythonAIServiceClient, 'extractDocument');

    const res = await request
      .post('/api/chat/upload')
      .attach('file', Buffer.from('col1,col2\nval1,val2'), 'sample.csv');

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(res.body.error).toContain('"sample.csv" was not extracted');
    expect(extract.called).toBeFalse();
  });
});
