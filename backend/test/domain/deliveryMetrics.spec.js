import { measureChurnPct, measureMttrHours, measureReviewHours } from '../../src/domain/deliveryMetrics.js';

const now = Date.parse('2026-12-26T00:00:00Z');
const ago = (days) => new Date(now - days * 86400000).toISOString();

describe('delivery metrics', () => {
  it('averages ended incidents and outages, counting an outage inside a logged incident once', () => {
    const at = (from, to) => ({ start: ago(from), end: to === null ? null : ago(to) });
    expect(measureMttrHours([at(5, 4)], [at(4.9, 4.8), at(2, 1.5), at(0.1, null)], 10, now)).toBe(18);
    expect(measureMttrHours([at(1, null), at(40, 35)], [], 10, now)).toBeNull();
  });

  it('takes the first review by anyone but a bot, the author included', () => {
    const review = (login, days, type = 'User') => ({ submittedAt: ago(days), author: { login, __typename: type } });
    const pr = { createdAt: ago(3), mergedAt: ago(0.5), author: { login: 'sam' }, reviews: { nodes: [review('ci', 2.8, 'Bot'), review('sam', 2), review('lee', 1)] } };
    expect(measureReviewHours([pr])).toEqual({ hours: 24, reviewed: 1, byMerge: 0 });
  });

  it('uses the merge by the author or a team member when there is no review', () => {
    const pr = (merger) => ({ createdAt: ago(3), mergedAt: ago(1), author: { login: 'sam' }, mergedBy: { login: merger }, reviews: { nodes: [] } });
    expect(measureReviewHours([pr('sam')])).toEqual({ hours: 48, reviewed: 1, byMerge: 1 });
    expect(measureReviewHours([pr('Kim')], new Set(['kim'])).byMerge).toBe(1);
    expect(measureReviewHours([pr('stranger')], new Set(['kim']))).toEqual({ hours: null, reviewed: 0, byMerge: 0 });
  });

  it('counts lines reworked within 21 days, not moved, generated or older lines', () => {
    const pr = (days, patch, filename = 'a.js') => ({ merged_at: ago(days), files: [{ filename, patch }] });
    const first = pr(28, '+const one = 1;\n+const two = 2;\n+}');
    expect(measureChurnPct([pr(20, '-const one = 1;'), first])).toBe(50);
    expect(measureChurnPct([first, pr(20, '-const one = 1;\n+const one = 1;')])).toBe(0);
    expect(measureChurnPct([first, pr(2, '-const one = 1;')])).toBe(0);
    expect(measureChurnPct([pr(5, '+"version": 1', 'package-lock.json')])).toBeNull();
  });
});
