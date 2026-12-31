import { briefRecords, buildAgenda, finishedSince } from '../../src/domain/oneOnOnePrep.js';

describe('1-on-1 agenda', () => {
  const ticket = (key, over = {}) => ({ key, summary: 'Work', state: 'In Progress', url: `https://j/${key}`, kind: null, inProgress: true, reasons: [], ...over });

  it('orders topics by urgency and says where each comes from', () => {
    const agenda = buildAgenda({
      tickets: [ticket('A-1'), ticket('A-2', { kind: 'OVERDUE', reasons: ['Due 2026-12-01, 21 days ago, and not done.'] }), ticket('A-3', { kind: 'BLOCKED', reasons: ['Blocked: it is flagged.'] })],
      pullRequests: [{ number: 7, title: 'Cache', stuck: true, reasons: ['has merge conflicts'], url: 'https://g/7' }, { number: 8, title: 'Fine', stuck: false, reasons: [] }],
      actions: [{ title: 'Write the runbook', suggestedAction: '' }],
    });
    expect(agenda.map((a) => a.topic)).toEqual(['Unblock A-3: Work', 'Agree a new date or scope for A-2: Work', 'Get PR #7 moving: Cache', 'Follow up: Write the runbook', 'Check progress on A-1: Work']);
    expect(agenda.every((a) => a.why)).toBeTrue();
    expect(agenda[2]).toEqual(jasmine.objectContaining({ why: 'It has merge conflicts.', url: 'https://g/7' }));
  });

  it('limits routine progress checks and invents nothing without data', () => {
    expect(buildAgenda({ tickets: ['1', '2', '3', '4', '5'].map((k) => ticket(k)) }).length).toBe(3);
    expect(buildAgenda({ tickets: [ticket('T', { inProgress: false })] })).toEqual([]);
  });
});

describe('1-on-1 brief records', () => {
  const ticket = (key, reasons = []) => ({ key, summary: 'Work', state: 'In Progress', url: `https://j/${key}`, dueDate: null, kind: reasons.length ? 'BLOCKED' : null, reasons });
  const none = { tickets: [], pullRequests: [] };

  it('puts urgent work first, finished work last, and links the tickets a record waits on', () => {
    const records = briefRecords({
      tickets: [ticket('EN-1'), ticket('EN-2', ['Blocked: it waits on EN-9.'])],
      pullRequests: [{ number: 7, title: 'Cache', url: 'https://g/7', openHours: 50, stuck: true, reasons: ['has merge conflicts'] }],
      actions: [{ title: 'Runbook' }],
      finished: { tickets: [{ key: 'EN-0', title: 'Login', url: null }], pullRequests: [] },
    });
    expect(records.map((r) => r.id)).toEqual(['EN-2', '#7', 'EN-1', 'action 1', 'EN-0']);
    expect(records.map((r) => r.links)).toEqual([['EN-9'], [], [], [], []]);
  });

  it('keeps room for finished work when there is a lot of open work', () => {
    const many = Array.from({ length: 30 }, (_, i) => ticket(`EN-${i + 1}`));
    const records = briefRecords({ tickets: many, finished: { ...none, pullRequests: [{ number: 3, title: 'Done', url: null }] } });
    expect(records.length).toBe(13);
    expect(records.at(-1).id).toBe('#3');
  });

  it('looks back to the last 1-on-1, or two weeks when none is known', () => {
    expect(finishedSince('2026-12-01T09:00:00.000Z')).toBe('2026-12-01T09:00:00.000Z');
    expect(finishedSince(null, Date.parse('2026-12-31T00:00:00Z'))).toBe('2026-12-17T00:00:00.000Z');
  });
});
