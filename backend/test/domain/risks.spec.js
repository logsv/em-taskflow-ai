import { blockedTicketRisk, draftNudge, sprintRisk, stalledPrRisk, unevenWork } from '../../src/domain/risks.js';
import { openPullRequest } from '../../src/domain/auditSignals.js';

const NOW = '2026-12-27T12:00:00.000Z';
const hoursAgo = (h) => new Date(Date.parse(NOW) - h * 3600000).toISOString();

describe('Risk rules', () => {
  const pr = (hours) => openPullRequest({ number: 7, title: 'Feature', created_at: hoursAgo(hours), user: { login: 'sam' }, html_url: 'https://github.com/o/r/pull/7' }, { mergeable: 'CONFLICTING', isDraft: true }, Date.parse(NOW));

  it('flag a pull request open for more than a day, with its figures, link and read time', () => {
    expect(stalledPrRisk(pr(24), NOW)).toBeNull();
    expect(stalledPrRisk(pr(30), NOW)).toEqual({
      riskKey: 'stalled_pr:https://github.com/o/r/pull/7', rule: 'stalled_pr', recordId: '#7', recordUrl: 'https://github.com/o/r/pull/7', title: 'Feature', ownerName: 'sam',
      readAt: NOW, figures: { hours_open: 30, limit_hours: 24, why: ['has merge conflicts', 'is still a draft'] },
    });
  });

  it('flag a blocked ticket, not an overdue one', () => {
    const ticket = { key: 'ENG-1', summary: 'Login', assignee: null, url: null, reasons: ['Blocked: it is flagged.'] };
    expect(blockedTicketRisk({ ...ticket, kind: 'OVERDUE' }, NOW)).toBeNull();
    expect(blockedTicketRisk({ ...ticket, kind: 'BLOCKED' }, NOW)).toEqual(jasmine.objectContaining({ riskKey: 'blocked_ticket:ENG-1', figures: { reasons: ticket.reasons } }));
  });

  it('flag a sprint whose finished share is 20 points behind the time used', () => {
    const issues = (done, total) => Array.from({ length: total }, (_, i) => ({ fields: { status: { statusCategory: { key: i < done ? 'done' : 'new' } } } }));
    const sprint = (done, total, more = false) => ({ id: 68, name: 'Sprint 3', start_date: hoursAgo(12), end_date: hoursAgo(-12), issues: issues(done, total), more });
    expect(sprintRisk(sprint(4, 10), NOW)).toBeNull(); // 40% done at 50%
    expect(sprintRisk(sprint(0, 0), NOW)).toBeNull();
    const risk = sprintRisk(sprint(3, 10), NOW, 'https://x.atlassian.net/');
    expect(risk.figures).toEqual({ tickets_done: 3, tickets_total: 10, done_pct: 30, time_used_pct: 50, hours_left: 12 });
    expect(risk.recordUrl).toBe('https://x.atlassian.net/issues/?jql=sprint%20%3D%2068');
    expect(() => sprintRisk(sprint(3, 10, true), NOW)).toThrowError(/every ticket/);
  });
});

describe('Uneven work', () => {
  it('names a person only when they hold more than half of at least 4 open tickets', () => {
    expect(unevenWork({ Priya: 9, Sam: 1 })).toBe('Priya holds 9 of the 10 open tickets');
    expect(unevenWork({ Priya: 2, Sam: 2 })).toBeNull();
    expect(unevenWork({ Priya: 3 })).toBeNull();
    expect(unevenWork({})).toBeNull();
  });
});

describe('Drafted nudge', () => {
  const risk = { ...stalledPrRisk(openPullRequest({ number: 7, title: 'Fix <!channel> & login', created_at: hoursAgo(30), user: { login: 'sam' }, html_url: 'https://g/7' }, null, Date.parse(NOW)), NOW) };

  it('shows the problem, the cause with linked records and the next step', () => {
    const finding = { causeFound: true, cause: 'It waits on ENG-2.', records: [{ id: 'ENG-2', url: 'https://j/ENG-2' }], nextStep: 'Finish ENG-2.' };
    expect(draftNudge({ ...risk, finding })).toBe([
      '*Stalled pull request:* <https://g/7|#7> Fix &lt;!channel&gt; &amp; login',
      'Open for 30 hours.',
      'Likely cause: It waits on ENG-2. (<https://j/ENG-2|ENG-2>)',
      'sam, suggested next step: Finish ENG-2.',
    ].join('\n'));
  });

  it('asks instead of guessing when no cause was found', () => {
    const text = draftNudge({ ...risk, finding: { causeFound: false, records: [] } });
    expect(text).not.toContain('Likely cause');
    expect(text).toContain('sam, what is needed to move this forward?');
  });
});
