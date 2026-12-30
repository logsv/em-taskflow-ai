import express from 'express';
import supertest from 'supertest';
import adminRouter from '../../src/routes/admin/index.js';
import databaseService from '../../src/db/postgres.js';

describe('GET /api/admin/risks', () => {
  const request = supertest(express().use('/api/admin', adminRouter));

  it('returns the stored risks with their rule and figures in words', async () => {
    const risk = { id: 1, rule: 'blocked_ticket', recordId: 'ENG-1', workflowId: 'risk-nudge-1', figures: { reasons: ['Blocked: it is flagged.'] } };
    spyOn(databaseService, 'listRisks').and.resolveTo([risk]);
    const res = await request.get('/api/admin/risks').expect(200);
    expect(res.body.risks).toEqual([{ ...risk, ruleTitle: 'Blocked ticket', ruleText: jasmine.any(String), description: 'Blocked: it is flagged.' }]);
  });

  it('reports a failed read as an error, not as an empty list', async () => {
    spyOn(databaseService, 'listRisks').and.rejectWith(new Error('database down'));
    const res = await request.get('/api/admin/risks');
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.body.risks).toBeUndefined();
  });
});
