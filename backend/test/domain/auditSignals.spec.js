import { oneOnOneCadence, prBlockers, ticketSignal } from '../../src/domain/auditSignals.js';

const NOW = new Date('2026-12-22T10:00:00Z').getTime();
const DAY = 86400000;
const daysFromNow = (d) => new Date(NOW + d * DAY).toISOString();

describe('Audit signals', () => {
  describe('prBlockers', () => {
    const pr = (over = {}, checks = 'SUCCESS') => ({
      mergeable: 'MERGEABLE', isDraft: false, reviewDecision: null, baseRefName: 'main',
      reviewRequests: { totalCount: 0 }, latestReviews: { nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: checks ? { state: checks } : null } }] }, ...over,
    });
    const keys = (p) => prBlockers(p).map((b) => b.key);
    const review = (state) => ({ latestReviews: { nodes: [{ state }] } });

    it('names every real reason, conflicts first', () => {
      expect(keys(pr({ mergeable: 'CONFLICTING' }, 'FAILURE'))).toEqual(['conflict', 'checks', 'no_reviewer']);
      expect(prBlockers(pr({ mergeable: 'CONFLICTING' }))[0].action).toBe('Resolve the conflicts with main.');
    });

    it('tells the review states apart', () => {
      expect(keys(pr({ reviewRequests: { totalCount: 1 } }))).toEqual(['waiting_review']);
      expect(keys(pr(review('CHANGES_REQUESTED')))).toEqual(['changes_requested']);
      expect(keys(pr(review('APPROVED')))).toEqual(['ready']);
      expect(keys(pr({ isDraft: true }))).toEqual(['draft']);
    });

    it('claims nothing GitHub did not say', () => {
      expect(prBlockers(undefined)).toEqual([]);
      expect(keys(pr({ mergeable: 'UNKNOWN', ...review('APPROVED') }))).toEqual([]);
      expect(keys(pr(review('APPROVED'), 'PENDING'))).toEqual([]);
      expect(keys(pr(review('COMMENTED')))).toEqual([]);
    });
  });

  describe('ticketSignal', () => {
    const issue = (fields = {}) => ({
      key: 'SCRUM-1', self: 'https://acme.atlassian.net/rest/api/3/issue/1',
      fields: { summary: 'Login', status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Medium' }, created: daysFromNow(-30), ...fields },
    });
    const signal = (fields, opts = {}) => ticketSignal(issue(fields), { now: NOW, ...opts });
    const link = (category) => ({ issuelinks: [{ type: { inward: 'is blocked by' }, inwardIssue: { key: 'SCRUM-9', fields: { status: { statusCategory: { key: category } } } } }] });

    it('finds a blocked ticket by status, flag or an open blocking link', () => {
      expect(signal({ status: { name: 'Blocked', statusCategory: { key: 'indeterminate' } } }).kind).toBe('BLOCKED');
      expect(signal({}, { flaggedKeys: new Set(['SCRUM-1']) }).reasons).toEqual(['Blocked: it is flagged.']);
      expect(signal(link('new')).reasons).toEqual(['Blocked: it waits on SCRUM-9.']);
      expect(signal(link('done'))).toBeNull();
      expect(signal({ status: { name: 'Unblocked', statusCategory: { key: 'indeterminate' } } })).toBeNull();
    });

    it('counts a ticket as overdue only after its due day, and never when done', () => {
      expect(signal({ duedate: '2026-12-22' })).toBeNull();
      expect(signal({ duedate: '2026-12-21' })).toEqual(jasmine.objectContaining({ kind: 'OVERDUE', reasons: ['Due 2026-12-21, 1 day ago, and not done.'], url: 'https://acme.atlassian.net/browse/SCRUM-1' }));
      expect(signal({ duedate: '2026-12-01', status: { name: 'Done', statusCategory: { key: 'done' } } })).toBeNull();
    });

    it('reports high priority work that has not started for a week', () => {
      expect(signal({ priority: { name: 'High' } }).kind).toBe('NOT_STARTED');
      expect(signal({ priority: { name: 'High' }, created: daysFromNow(-3) })).toBeNull();
      expect(signal({ priority: { name: 'High' }, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } })).toBeNull();
    });

    it('gives no link when the site is unknown', () => {
      expect(ticketSignal({ ...issue({ duedate: '2026-12-01' }), self: 'https://api.atlassian.com/ex/jira/x/rest/api/3/issue/1' }, { now: NOW }).url).toBeNull();
    });
  });

  describe('oneOnOneCadence', () => {
    const sam = { id: 'mem_sam', email: 'Sam@x.io' };
    const meet = (days, over = {}) => ({
      start: { dateTime: daysFromNow(days) },
      attendees: [{ email: 'me@x.io', self: true }, { email: 'sam@x.io', responseStatus: 'accepted' }], ...over,
    });
    const check = (events, members = [sam]) => oneOnOneCadence(events, members, { now: NOW })[0];

    it('uses the latest past meeting between the two people', () => {
      expect(check([meet(-30), meet(-5)])).toEqual(jasmine.objectContaining({ daysSince: 5, overdue: false }));
      expect(check([meet(-20)])).toEqual(jasmine.objectContaining({ daysSince: 20, overdue: true }));
    });

    it('does not chase a member whose next 1-on-1 is already booked', () => {
      expect(check([meet(-20), meet(3)]).overdue).toBeFalse();
    });

    it('ignores group, declined, cancelled and all-day events, but not a meeting room', () => {
      const pair = meet(-2).attendees;
      const ignored = [
        meet(-2, { attendees: [...pair, { email: 'ann@x.io' }] }),
        meet(-2, { attendees: [pair[0], { ...pair[1], responseStatus: 'declined' }] }),
        meet(-2, { status: 'cancelled' }),
        meet(-2, { start: { date: '2026-12-20' } }),
      ];
      expect(check(ignored)).toEqual(jasmine.objectContaining({ daysSince: null, overdue: true }));
      expect(check([meet(-2, { attendees: [...pair, { email: 'room@x.io', resource: true }] })]).daysSince).toBe(2);
    });

    it('leaves out a member without an email, who cannot be matched', () => {
      expect(oneOnOneCadence([meet(-2)], [{ id: 'mem_x', displayName: 'X' }], { now: NOW })).toEqual([]);
    });
  });
});
