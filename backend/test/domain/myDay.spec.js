import { isMyMeeting, notionTitle, parseTodos, pickTodoPage, pullRequestsForMe } from '../../src/domain/myDay.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
const page = (title, last_edited_time, object = 'page') => ({ id: title, object, title: [{ plain_text: title }], last_edited_time });

describe('My Day rules', () => {
  const pr = (number, login, extra = {}) => ({ number, title: `PR ${number}`, html_url: `https://github.com/o/r/pull/${number}`, user: { login }, created_at: '2026-12-21T10:00:00Z', ...extra });
  const state = (over = {}) => ({ mergeable: 'MERGEABLE', baseRefName: 'main', reviewRequests: { totalCount: 1 }, latestReviews: { nodes: [] }, ...over });

  it('puts reviews that wait on me first, then my pull requests, then stuck team ones', () => {
    const states = new Map([[1, state({ mergeable: 'CONFLICTING' })], [2, state()], [3, state()], [4, state()]]);
    const rows = pullRequestsForMe([pr(1, 'ana'), pr(2, 'Priya'), pr(3, 'ben', { requested_reviewers: [{ login: 'priya' }] }), pr(4, 'ben')], states, 'priya', NOW);
    expect(rows.map((r) => [r.number, r.relation])).toEqual([[3, 'review'], [2, 'mine'], [1, 'team']]);
    expect(rows[0].nextStep).toBe('Review it.');
    expect(rows[2]).toEqual(jasmine.objectContaining({ openHours: 24, reasons: ['has merge conflicts', 'is waiting for review'], nextStep: 'Resolve the conflicts with main.' }));
  });

  it('claims no pull request as mine when the owner has no GitHub name', () => {
    const rows = pullRequestsForMe([pr(1, undefined)], new Map([[1, state({ mergeable: 'CONFLICTING' })]]), null, NOW);
    expect(rows.map((r) => r.relation)).toEqual(['team']);
  });

  it('picks the most recently edited todo page, and only pages titled as todos', () => {
    const picked = pickTodoPage([page('Todo', '2025-08-09T00:00:00Z'), page('Todo: 16 Jan, 2026', '2026-09-01T00:00:00Z'),
      page('Todo tracker', '2026-12-01T00:00:00Z', 'database'), page('Passwords', '2026-12-20T00:00:00Z'), page('Mastodon notes', '2026-12-20T00:00:00Z')]);
    expect(picked.id).toBe('Todo: 16 Jan, 2026');
    expect(pickTodoPage([page('Notes', '2026-12-20T00:00:00Z')])).toBeNull();
    expect(notionTitle({ properties: { Name: { type: 'title', title: [{ plain_text: 'To-do' }] } } })).toBe('To-do');
  });

  it('reads checkboxes from both Notion shapes and ignores everything else', () => {
    const line = (t) => ({ type: 'paragraph', paragraph: { rich_text: [{ plain_text: t }] } });
    expect(parseTodos([line('- [ ] Call **Ana** about [the plan](https://x)'), line('- [x] Done'), line('Plain text'), line('- [ ] '),
      { type: 'to_do', to_do: { checked: false, rich_text: [{ plain_text: 'From REST' }] } }])).toEqual([
      { text: 'Call Ana about the plan', done: false }, { text: 'Done', done: true }, { text: 'From REST', done: false },
    ]);
  });

  it('leaves out meetings I declined, cancelled events and working locations', () => {
    expect(isMyMeeting({ attendees: [{ self: true, responseStatus: 'declined' }] })).toBeFalse();
    expect(isMyMeeting({ status: 'cancelled' })).toBeFalse();
    expect(isMyMeeting({ eventType: 'workingLocation' })).toBeFalse();
    expect(isMyMeeting({ attendees: [{ self: true, responseStatus: 'needsAction' }, { responseStatus: 'declined' }] })).toBeTrue();
  });
});
