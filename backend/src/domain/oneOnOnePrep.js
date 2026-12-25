/**
 * Agenda for a 1-on-1, built only from open work that was read live. Every topic carries the
 * record it comes from. No scores, no comparison with other people, no generated advice.
 */
const MAX_IN_PROGRESS = 3;

/**
 * @param {{ tickets: object[], pullRequests: object[], actions: object[] }} work
 * @returns {{ topic: string, why: string, url: string | null }[]} most urgent first
 */
export function buildAgenda({ tickets = [], pullRequests = [], actions = [] }) {
  const ticket = (t, topic) => ({ topic: `${topic} ${t.key}: ${t.summary}`, why: t.reasons.join(' ') || `Status: ${t.state}.`, url: t.url });
  const signalled = (kind, topic) => tickets.filter((t) => t.kind === kind).map((t) => ticket(t, topic));
  return [
    ...signalled('BLOCKED', 'Unblock'),
    ...signalled('OVERDUE', 'Agree a new date or scope for'),
    ...pullRequests.filter((p) => p.stuck).map((p) => ({ topic: `Get PR #${p.number} moving: ${p.title}`, why: `It ${p.reasons.join(' and ')}.`, url: p.url })),
    ...actions.map((a) => ({ topic: `Follow up: ${a.title}`, why: a.suggestedAction || 'Open action item.', url: null })),
    ...signalled('NOT_STARTED', 'Decide when to start'),
    ...tickets.filter((t) => !t.kind && t.inProgress).slice(0, MAX_IN_PROGRESS).map((t) => ticket(t, 'Check progress on')),
  ];
}
