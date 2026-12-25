import { buildAgenda } from '../../src/domain/oneOnOnePrep.js';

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
