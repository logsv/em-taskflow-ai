import express from 'express';
import supertest from 'supertest';
import apiRouter from '../../src/routes/api.js';
import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';
import { githubClient } from '../../src/integrations/clients/GitHubClient.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';

describe('GET /api/v1/people/:id', () => {
  const app = express().use('/api/v1', apiRouter);
  const get = (id) => supertest(app).get(`/api/v1/people/${id}`);
  const DAY = 86400000;
  const at = (days) => new Date(Date.now() + days * DAY).toISOString();
  const oneOnOne = (days, email) => ({ start: { dateTime: at(days) }, attendees: [{ email: 'me@x.io', self: true }, { email }] });
  const ana = { id: 'mem_ana', displayName: 'Ana', email: 'ana@x.io', githubUsername: 'ana-g', jiraEmail: 'ana@x.io', skills: { ARCH: 2 } };
  const me = { id: 'mem_me', displayName: 'Me', email: 'me@x.io' };
  const bare = { id: 'mem_bare', displayName: 'Bare' };
  let search;

  beforeEach(() => {
    spyOn(identityService, 'getAllMembers').and.resolveTo([ana, me, bare]);
    spyOn(identityService, 'getOwnerMember').and.resolveTo(me);
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 't', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'getPullRequests').and.resolveTo([{ number: 7, title: 'Hers', user: { login: 'Ana-G' }, created_at: at(-3) }, { number: 8, title: 'Other', user: { login: 'ben' }, created_at: at(-3) }]);
    spyOn(githubClient, 'getOpenPrStates').and.resolveTo(new Map([[7, { mergeable: 'CONFLICTING', baseRefName: 'main', reviewRequests: { totalCount: 1 } }]]));
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    search = spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => ({ issues: jql.includes('Flagged') ? [] : [{ key: 'E-1', fields: { summary: 'Pay', created: at(-1), status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }], total: 1 }));
    spyOn(googleCalendarClient, 'resolveCredentials').and.resolveTo({ apiKey: 'k' });
    spyOn(googleCalendarClient, 'getEvents').and.resolveTo([oneOnOne(-20, 'ana@x.io'), oneOnOne(-6, 'ana@x.io'), oneOnOne(3, 'ana@x.io'), oneOnOne(-1, 'ben@x.io')]);
    spyOn(databaseService, 'listActionItems').and.callFake(async ({ status }) => (status === 'PENDING' ? [{ id: 'a1', title: 'Runbook', assigneeName: 'Ana' }, { id: 'a2', title: 'Not hers', assigneeName: 'Anabel' }] : []));
  });

  it('shows only this person\'s open work, their 1-on-1s and an agenda', async () => {
    const { body } = await get('mem_ana');
    expect(body.pullRequests.items.map((p) => p.number)).toEqual([7]);
    expect(body.tickets.items.map((t) => t.key)).toEqual(['E-1']);
    expect(body.actions.items.map((a) => a.id)).toEqual(['a1']);
    expect(Math.round((Date.now() - Date.parse(body.oneOnOnes.lastAt)) / DAY)).toBe(6);
    expect(Math.round((Date.parse(body.oneOnOnes.nextAt) - Date.now()) / DAY)).toBe(3);
    expect(body.agenda.map((a) => a.topic)).toEqual(['Get PR #7 moving: Hers', 'Follow up: Runbook', 'Check progress on E-1: Pay']);
    expect(search.calls.argsFor(0)[0]).toContain('assignee = "ana@x.io"');
  });

  it('sends no skill ratings or email to the page', async () => {
    const { text } = await get('mem_ana');
    expect(text).not.toMatch(/ARCH|ana@x\.io/);
  });

  it('says a person is not linked, instead of reporting no work', async () => {
    const { body } = await get('mem_bare');
    expect([body.pullRequests, body.tickets, body.oneOnOnes].map((s) => s.status)).toEqual(['not_linked', 'not_linked', 'not_linked']);
  });

  it('keeps the other sources when one fails, and does not count 1-on-1s with yourself', async () => {
    search.and.rejectWith(new Error('down'));
    const { body } = await get('mem_me');
    expect(body.tickets.status).toBe('unavailable');
    expect(body.actions.status).toBe('ok');
    expect(body.oneOnOnes.status).toBe('self');
  });

  it('answers 404 for someone who is not on the roster', async () => {
    expect((await get('mem_nobody')).status).toBe(404);
  });
});
