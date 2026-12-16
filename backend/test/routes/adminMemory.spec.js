import express from 'express';
import supertest from 'supertest';
import { createMemoryRoutes } from '../../src/routes/admin/memory.js';
import { MEMORY_VECTOR_DIMENSIONS } from '../../src/services/episodicMemory.js';

const memory = { id: 5, kind: 'fact', subjectType: 'engineer', subjectId: 'mem_alex', content: 'Alex leads payments' };

function setup({ embedder } = {}) {
  const db = {
    listMemories: jasmine.createSpy('listMemories').and.resolveTo({ memories: [memory], total: 1 }),
    getMemoryStats: jasmine.createSpy('getMemoryStats').and.resolveTo({ active: 1, inactive: 2, needsEmbedding: 1 }),
    editMemory: jasmine.createSpy('editMemory').and.callFake(async (id, m) => (id === 5 ? { ...memory, ...m } : null)),
    deleteMemory: jasmine.createSpy('deleteMemory').and.callFake(async (id) => (id === 5 ? [5, 3] : [])),
  };
  const maintenance = {
    getEmbeddingModel: () => 'nomic-embed-text',
    getRetention: () => ({ retentionDays: 365, historyDays: 30 }),
    runMaintenance: jasmine.createSpy('runMaintenance').and.resolveTo({ purged: { expired: 0, history: 1 }, embedding: { reembedded: 1, remaining: 0, model: 'nomic-embed-text' } }),
  };
  const app = express();
  app.use(express.json());
  app.use('/api/v1/admin', createMemoryRoutes({
    db,
    maintenance,
    embedder: embedder || { embedTexts: async () => ({ model: 'nomic-embed-text', dimensions: MEMORY_VECTOR_DIMENSIONS, embeddings: [[0.5]] }) },
  }));
  return { db, maintenance, request: supertest(app) };
}

describe('Admin chat memory routes', () => {
  it('lists memories with filters, counts and the retention windows', async () => {
    const { db, request } = setup();
    const res = await request.get('/api/v1/admin/memories?status=all&subjectType=engineer&q=alex&limit=20&offset=40').expect(200);
    expect(db.listMemories).toHaveBeenCalledWith({ status: 'all', subjectType: 'engineer', search: 'alex', limit: '20', offset: '40' });
    expect(db.getMemoryStats).toHaveBeenCalledWith('nomic-embed-text');
    expect(res.body.memories).toEqual([memory]);
    expect(res.body.total).toBe(1);
    expect(res.body.stats).toEqual({ active: 1, inactive: 2, needsEmbedding: 1, embeddingModel: 'nomic-embed-text' });
    expect(res.body.retention).toEqual({ retentionDays: 365, historyDays: 30 });
  });

  it('ignores unknown filter values', async () => {
    const { db, request } = setup();
    await request.get('/api/v1/admin/memories?status=bogus&subjectType=planet').expect(200);
    expect(db.listMemories.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ status: 'active', subjectType: null }));
  });

  it('edits a memory and stores the new vector', async () => {
    const { db, request } = setup();
    const res = await request.patch('/api/v1/admin/memories/5').send({ content: '  Alex leads auth  ', kind: 'decision' }).expect(200);
    expect(db.editMemory).toHaveBeenCalledWith(5, { kind: 'decision', content: 'Alex leads auth', embedding: [0.5], embeddingModel: 'nomic-embed-text' });
    expect(res.body.embedded).toBeTrue();
  });

  it('saves an edit without a vector when embedding is unavailable', async () => {
    const { db, request } = setup({ embedder: { embedTexts: async () => { throw new Error('ECONNREFUSED'); } } });
    const res = await request.patch('/api/v1/admin/memories/5').send({ content: 'Alex leads auth' }).expect(200);
    expect(db.editMemory.calls.mostRecent().args[1]).toEqual({ kind: null, content: 'Alex leads auth', embedding: null, embeddingModel: null });
    expect(res.body.embedded).toBeFalse();
  });

  it('rejects empty or long text, an unknown kind and a bad id, and 404s an inactive memory', async () => {
    const { db, request } = setup();
    expect((await request.patch('/api/v1/admin/memories/5').send({ content: '   ' }).expect(400)).body.code).toBe('VALIDATION');
    await request.patch('/api/v1/admin/memories/5').send({ content: 'x'.repeat(301) }).expect(400);
    await request.patch('/api/v1/admin/memories/5').send({ content: 'ok', kind: 'rumour' }).expect(400);
    await request.patch('/api/v1/admin/memories/abc').send({ content: 'ok' }).expect(400);
    expect(db.editMemory).not.toHaveBeenCalled();
    expect((await request.patch('/api/v1/admin/memories/9').send({ content: 'ok' }).expect(404)).body.code).toBe('NOT_FOUND');
  });

  it('deletes a memory with its earlier versions, and 404s an unknown one', async () => {
    const { request } = setup();
    expect((await request.delete('/api/v1/admin/memories/5').expect(200)).body.deletedIds).toEqual([5, 3]);
    await request.delete('/api/v1/admin/memories/9').expect(404);
  });

  it('runs maintenance on demand, and answers 409 while a run is in progress', async () => {
    const { maintenance, request } = setup();
    const res = await request.post('/api/v1/admin/memories/maintenance').expect(200);
    expect(res.body.embedding.reembedded).toBe(1);
    maintenance.runMaintenance.and.resolveTo({ skipped: true });
    await request.post('/api/v1/admin/memories/maintenance').expect(409);
  });
});
