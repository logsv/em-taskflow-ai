import { jiraHealth, STALE_TICKET_DAYS } from '../../src/domain/spaceHealth.js';

describe('Jira space health', () => {
  const NOW = Date.parse('2026-12-31T12:00:00Z');
  const daysAgo = (days) => new Date(NOW - days * 86400000).toISOString();
  const issue = (key, over = {}) => ({ key, fields: { summary: `Work ${key}`, assignee: { displayName: 'Sam' }, updated: daysAgo(1), status: { name: 'To Do' }, priority: { name: 'Medium' }, issuetype: { name: 'Story' }, ...over } });
  const check = (issues, estimated = new Set(issues.map((i) => i.key))) => {
    const health = jiraHealth({ issues, estimated, siteUrl: 'https://j' }, NOW);
    return { ...health, count: Object.fromEntries(health.problems.map((p) => [p.key, p.count])) };
  };

  it('counts each problem over all tickets, with the limit itself included', () => {
    const { count, checked } = check([
      issue('EN-1', { assignee: null }),
      issue('EN-2', { duedate: '2026-12-30' }),
      issue('EN-3', { duedate: '2026-12-31', updated: daysAgo(STALE_TICKET_DAYS - 1) }),
      issue('EN-4', { updated: daysAgo(STALE_TICKET_DAYS) }),
      issue('EN-5', { updated: daysAgo(STALE_TICKET_DAYS + 1), assignee: null }),
    ], new Set(['EN-1', 'EN-2']));
    expect(checked).toBe(5);
    expect(count).toEqual({ overdue: 1, no_assignee: 2, no_estimate: 3, stale: 2 });
  });

  it('does not ask epics and subtasks for an estimate', () => {
    const { problems } = check([issue('EN-1', { issuetype: { name: 'Epic', hierarchyLevel: 1 } }), issue('EN-2', { issuetype: { name: 'Sub-task', subtask: true } }), issue('EN-3')], new Set());
    expect(problems.find((p) => p.key === 'no_estimate')).toEqual(jasmine.objectContaining({ count: 1, checked: 1, items: [{ label: 'EN-3 Work EN-3', url: 'https://j/browse/EN-3' }] }));
  });

  it('says "not checked", not zero, when estimates could not be read', () => {
    expect(check([issue('EN-1')], null).count.no_estimate).toBeNull();
    expect(check([], null).count.no_estimate).toBe(0);
  });

  it('gives the playbook only tickets with a problem, overdue and high priority ones first', () => {
    const { records } = check([
      issue('EN-1'), issue('EN-2', { assignee: null }), issue('EN-3', { duedate: '2026-12-01' }),
      issue('EN-4', { duedate: '2026-12-20', priority: { name: 'High' } }), issue('EN-5', { assignee: null, updated: daysAgo(60) }),
    ]);
    expect(records.map((r) => r.id)).toEqual(['EN-4', 'EN-3', 'EN-5', 'EN-2']);
    expect(records[0].facts.problems).toEqual(['Due 2026-12-20, 11 days ago, and not done.']);
  });
});
