import express from 'express';
import supertest from 'supertest';
import apiRouter from '../../src/routes/api.js';
import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';
import { githubClient } from '../../src/integrations/clients/GitHubClient.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';
import { notionClient } from '../../src/integrations/clients/NotionClient.js';

describe('GET /api/v1/today/:source', () => {
  const app = express().use('/api/v1', apiRouter);
  const get = async (path) => (await supertest(app).get(`/api/v1/today/${path}`));
  const DAY = 'meetings?start=2026-12-21T18:30:00Z&end=2026-12-22T18:30:00Z';

  it('returns the meetings of the day the browser asked for, without join details', async () => {
    spyOn(googleCalendarClient, 'resolveCredentials').and.resolveTo({ apiKey: 'k' });
    const events = spyOn(googleCalendarClient, 'getEvents').and.resolveTo([
      { id: 'e1', summary: '1:1 Ana', description: 'Join https://meet.google.com/abc', start: { dateTime: '2026-12-22T09:00:00Z' }, end: { dateTime: '2026-12-22T09:30:00Z' }, attendees: [{ email: 'a@x.io', self: true }, { email: 'b@x.io' }] },
      { id: 'e2', summary: 'Skipped', start: { dateTime: '2026-12-22T10:00:00Z' }, attendees: [{ self: true, responseStatus: 'declined' }] },
    ]);
    const { body } = await get(DAY);
    expect(events.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({ timeMin: '2026-12-21T18:30:00.000Z', timeMax: '2026-12-22T18:30:00.000Z' }));
    expect(body.items).toEqual([jasmine.objectContaining({ id: 'e1', people: 2, allDay: false })]);
    expect(JSON.stringify(body)).not.toMatch(/meet\.google|@x\.io/);
  });

  it('rejects a missing day, a span longer than a day, and an unknown source', async () => {
    expect((await get('meetings')).status).toBe(400);
    expect((await get('meetings?start=2026-12-01T00:00:00Z&end=2026-12-22T00:00:00Z')).status).toBe(400);
    expect((await get('constructor')).status).toBe(404);
  });

  it('tells "not connected" and "unavailable" apart from an empty list', async () => {
    const readable = spyOn(jiraClient, 'isReadable').and.resolveTo(false);
    expect((await get('tickets')).body.status).toBe('not_connected');
    readable.and.resolveTo(true);
    const search = spyOn(jiraClient, 'searchJql').and.rejectWith(new Error('secret-host timed out'));
    const failed = await get('tickets');
    expect(failed.body.status).toBe('unavailable');
    expect(failed.text).not.toContain('secret-host');
    search.and.resolveTo({ issues: [], total: 0 });
    expect((await get('tickets')).body).toEqual(jasmine.objectContaining({ status: 'ok', items: [], total: 0 }));
  });

  it('lists my tickets with the blocked and overdue ones first', async () => {
    spyOn(jiraClient, 'isReadable').and.resolveTo(true);
    const issue = (key, fields = {}) => ({ key, fields: { summary: key, created: new Date().toISOString(), status: { name: 'To Do', statusCategory: { key: 'new' } }, ...fields } });
    const search = spyOn(jiraClient, 'searchJql').and.callFake(async (jql) => (jql.includes('Flagged')
      ? { issues: [issue('E-3')] }
      : { issues: [issue('E-1'), issue('E-2', { duedate: '2020-01-01' }), issue('E-3')], total: 3 }));
    const { body } = await get('tickets');
    expect(body.items.map((t) => [t.key, t.kind])).toEqual([['E-3', 'BLOCKED'], ['E-2', 'OVERDUE'], ['E-1', null]]);
    expect(search.calls.allArgs().every(([jql]) => jql.startsWith('(assignee = currentUser()) AND statusCategory != Done'))).toBeTrue();
  });

  it('says so when GitHub withholds the review states', async () => {
    spyOn(githubClient, 'resolveCredentials').and.resolveTo({ authHeader: 't', owner: 'o', repo: 'r' });
    spyOn(githubClient, 'getPullRequests').and.resolveTo([{ number: 5, title: 'Mine', user: { login: 'priya' }, created_at: '2026-12-20T00:00:00Z' }]);
    spyOn(githubClient, 'getOpenPrStates').and.rejectWith(new Error('403'));
    spyOn(identityService, 'getOwnerMember').and.resolveTo({ githubUsername: 'priya' });
    const { body } = await get('pull-requests');
    expect(body.items.map((p) => p.number)).toEqual([5]);
    expect(body.note).toContain('may be missing');
  });

  it('reads open todos from the latest todo page and opens no other page', async () => {
    spyOn(notionClient, 'isReadable').and.resolveTo(true);
    const result = (id, title, last_edited_time) => ({ id, object: 'page', title: [{ plain_text: title }], url: `https://notion.so/${id}`, last_edited_time });
    spyOn(notionClient, 'search').and.resolveTo({ results: [result('p1', 'cred', '2026-12-20'), result('p2', 'Todo', '2026-09-01')] });
    const read = spyOn(notionClient, 'getPageContent').and.resolveTo({ blocks: ['- [ ] Plan Q1', '- [x] Old'].map((t) => ({ type: 'paragraph', paragraph: { rich_text: [{ plain_text: t }] } })) });
    const { body } = await get('todos');
    expect(read.calls.allArgs()).toEqual([['p2']]);
    expect(body).toEqual(jasmine.objectContaining({ items: [{ text: 'Plan Q1', done: false }], done: 1 }));
    expect(body.page.title).toBe('Todo');
  });

  it('shows the most severe open action items', async () => {
    spyOn(databaseService, 'listActionItems').and.callFake(async ({ status }) => (status === 'PENDING'
      ? [{ id: 'a', severity: 'WARNING', status }, { id: 'b', severity: 'CRITICAL', status }] : [{ id: 'c', severity: 'INFO', status }]));
    const { body } = await get('actions');
    expect(body.items.map((i) => i.id)).toEqual(['b', 'a', 'c']);
    expect(body.total).toBe(3);
  });
});
