import express from 'express';
import supertest from 'supertest';
import adminRouter from '../../src/routes/admin/index.js';
import databaseService from '../../src/db/postgres.js';

describe('GET /api/admin/risks', () => {
  const request = supertest(express().use('/api/admin', adminRouter));

  it('returns the stored risks', async () => {
    const risk = { id: 'r1', recordId: 'ENG-1', workflowId: 'risk-nudge-r1' };
    spyOn(databaseService, 'listRisks').and.resolveTo([risk]);
    const res = await request.get('/api/admin/risks').expect(200);
    expect(res.body.risks).toEqual([risk]);
  });

  it('reports a failed read as an error, not as an empty list', async () => {
    spyOn(databaseService, 'listRisks').and.rejectWith(new Error('database down'));
    const res = await request.get('/api/admin/risks');
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.body.risks).toBeUndefined();
  });
});
