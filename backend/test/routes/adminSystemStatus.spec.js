import express from 'express';
import sinon from 'sinon';
import supertest from 'supertest';
import systemRouter from '../../src/routes/admin/system.js';
import ragService from '../../src/rag/index.js';
import healthApplicationService from '../../src/application/health/HealthApplicationService.js';
import githubSyncService from '../../src/services/githubSyncService.js';

describe('GET /admin/system-status Axiom entry', () => {
  const saved = {};
  const NAMES = ['AXIOM_TOKEN', 'AXIOM_DATASET'];

  beforeEach(() => {
    NAMES.forEach((name) => { saved[name] = process.env[name]; delete process.env[name]; });
    sinon.stub(healthApplicationService, 'getHealth').resolves({});
    sinon.stub(githubSyncService, 'getSyncStatus').resolves({});
    sinon.stub(ragService, 'getStatus').resolves({});
  });

  afterEach(() => {
    sinon.restore();
    NAMES.forEach((name) => { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; });
  });

  const getStatus = () => supertest(express().use(systemRouter)).get('/system-status').expect(200);

  it('reports the dataset when log shipping is set up, and never the token', async () => {
    Object.assign(process.env, { AXIOM_TOKEN: 'secret-token-value', AXIOM_DATASET: 'my-logs' });
    const res = await getStatus();
    expect(res.body.services.axiom).toEqual(jasmine.objectContaining({ status: 'configured', dataset: 'my-logs' }));
    expect(res.text).not.toContain('secret-token-value');
  });

  it('reports not_configured when either variable is missing', async () => {
    process.env.AXIOM_DATASET = 'my-logs';
    const res = await getStatus();
    expect(res.body.services.axiom).toEqual(jasmine.objectContaining({ status: 'not_configured', dataset: null }));
    expect(res.body.services.promptfoo.status).toBe('not_checked');
  });

  it('reports whether Langfuse is set up, and never the keys', async () => {
    Object.assign(process.env, { LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '' });
    expect((await getStatus()).body.services.langfuse.status).toBe('not_configured');
    Object.assign(process.env, { LANGFUSE_PUBLIC_KEY: 'pk-value', LANGFUSE_SECRET_KEY: 'sk-value' });
    const res = await getStatus();
    expect(res.body.services.langfuse.status).toBe('configured');
    expect(res.text).not.toMatch(/pk-value|sk-value/);
  });
});
