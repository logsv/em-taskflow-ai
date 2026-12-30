import { describe, it, expect } from 'vitest';
import { buildInbox, causeText, decisionText } from './inbox.js';

const risk = (id, rest = {}) => ({ id, recordUrl: `https://x/${id}`, workflowId: `risk-nudge-${id}`, decision: null, clearedAt: null, ...rest });
const item = (id, status, url) => ({ id, status, externalReference: { url }, updatedAt: '2026-12-01T00:00:00Z' });

describe('inbox', () => {
  it('puts each problem in one place', () => {
    const inbox = buildInbox(
      [risk(1), risk(2, { decision: 'REJECTED' }), risk(3, { workflowId: null }), risk(4, { clearedAt: '2026-12-02T00:00:00Z' })],
      [item('a', 'PENDING', 'https://x/1'), item('b', 'IN_PROGRESS', 'https://x/9'), item('c', 'DISMISSED', 'https://x/8'), item('d', 'PENDING', 'https://x/4'), item('e', 'PENDING', undefined)],
    );
    expect(inbox.waiting.map((w) => [w.risk.id, w.item?.id])).toEqual([[1, 'a']]);
    expect(inbox.open.map((o) => o.risk.id)).toEqual([2, 3]);
    expect(inbox.items.map((i) => i.id)).toEqual(['b', 'd', 'e']); // the risk of d is gone, its item is still open
    expect(inbox.history.map((h) => h.risk?.id || h.item.id)).toEqual([4, 'c']);
  });

  it('does not link records without an address', () => {
    expect(buildInbox([risk(1, { recordUrl: undefined })], [item('a', 'PENDING', undefined)]).waiting[0].item).toBeNull();
  });

  it('states every result plainly', () => {
    const text = (nudgeStatus, decision = 'APPROVED') => decisionText({ decision, nudgeStatus, decidedBy: 'Priya', channel: '#team' });
    expect(text('SENT')).toBe('Approved by Priya. Sent to #team.');
    expect(text('NOT_SENT')).toContain('nothing was sent');
    expect(text('NOT_NEEDED')).toContain('already gone');
    expect(text('UNKNOWN')).toContain('may or may not have arrived');
    expect(text('NOT_SENT', 'EXPIRED')).toContain('Nobody answered in time');
    expect(decisionText({ decision: null })).toBeNull();
    expect([causeText(null), causeText({ causeFound: false }), causeText({ causeFound: true, cause: 'X' })]).toEqual(['Not investigated yet.', 'Cause not found.', 'X']);
  });
});
