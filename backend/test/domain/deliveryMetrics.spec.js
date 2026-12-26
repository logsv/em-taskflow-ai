import { measureChurnPct, measureIncidents, measureReviewHours } from '../../src/domain/deliveryMetrics.js';

const now = Date.parse('2026-12-26T00:00:00Z');
const ago = (days) => new Date(now - days * 86400000).toISOString();

describe('delivery metrics', () => {
  it('counts overlapping incidents once and clips them to the window', () => {
    const res = measureIncidents([
      { created_at: ago(11), closed_at: ago(9) }, // one day inside the window
      { created_at: ago(5), closed_at: ago(4) },
      { created_at: ago(4.5), closed_at: ago(4) },
    ], 10, now);
    expect(res.availabilityPct).toBe(80);
    expect(res.mttrHours).toBe(28);
  });

  it('counts an open incident as downtime but not as a recovery', () => {
    expect(measureIncidents([{ created_at: ago(1), closed_at: null }], 10, now)).toEqual({ incidents: 1, mttrHours: null, availabilityPct: 90 });
  });

  it('takes the first review by another person, not the author or a bot', () => {
    const review = (login, days, type = 'User') => ({ submittedAt: ago(days), author: { login, __typename: type } });
    const pr = { createdAt: ago(3), author: { login: 'sam' }, reviews: { nodes: [review('sam', 2.9), review('ci', 2.8, 'Bot'), review('kim', 2), review('lee', 1)] } };
    expect(measureReviewHours([pr])).toBe(24);
    expect(measureReviewHours([{ ...pr, reviews: { nodes: [review('sam', 2)] } }])).toBeNull();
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
