/** What the Action Hub inbox shows, and in which order. No React and no requests here. */

const OPEN_ITEM = ['PENDING', 'IN_PROGRESS'];
export const isOpenItem = (item) => OPEN_ITEM.includes(item.status);

/** A proposed nudge that nobody has answered yet, about a problem that is still there. */
export const isWaiting = (risk) => Boolean(risk.workflowId) && !risk.decision && !risk.clearedAt;

/** The action item about the same pull request or ticket as this risk. */
const sameRecord = (risk) => (item) => Boolean(risk.recordUrl) && item.externalReference?.url === risk.recordUrl;

const time = (...dates) => new Date(dates.find(Boolean) || 0).getTime();
const closedAt = ({ risk, item }) => (risk ? time(risk.clearedAt) : time(item.completedAt, item.updatedAt, item.createdAt));

/**
 * An action item about the same record as an open risk is shown with that risk, so each problem
 * appears once.
 * @returns {{ waiting: object[], open: object[], items: object[], history: Array<{ risk?: object, item?: object }> }}
 *   waiting and open hold { risk, item }
 */
export function buildInbox(risks, items) {
  const linked = new Set();
  const withItem = (risk) => {
    const item = items.find(sameRecord(risk)) || null;
    if (item) linked.add(item.id);
    return { risk, item };
  };
  const stillOpen = risks.filter((r) => !r.clearedAt).map(withItem);
  const alone = items.filter((i) => !linked.has(i.id));
  return {
    waiting: stillOpen.filter(({ risk }) => isWaiting(risk)),
    open: stillOpen.filter(({ risk }) => !isWaiting(risk)),
    items: alone.filter(isOpenItem),
    history: [
      ...risks.filter((r) => r.clearedAt).map((risk) => ({ risk })),
      ...alone.filter((i) => !isOpenItem(i)).map((item) => ({ item })),
    ].sort((a, b) => closedAt(b) - closedAt(a)),
  };
}

/** What became of the proposed message, or null while it waits. */
export function decisionText({ decision, decidedBy, nudgeStatus, channel }) {
  if (!decision) return null;
  if (decision === 'EXPIRED') return 'Nobody answered in time, so nothing was sent.';
  if (decision === 'REJECTED') return `Dismissed by ${decidedBy}. Nothing was sent.`;
  const approved = `${decision === 'EDITED' ? 'Edited and approved' : 'Approved'} by ${decidedBy}.`;
  if (nudgeStatus === 'SENT') return `${approved} Sent to ${channel}.`;
  if (nudgeStatus === 'NOT_NEEDED') return `${approved} The problem was already gone, so nothing was sent.`;
  if (nudgeStatus === 'NOT_SENT') return `${approved} Slack did not accept the message, so nothing was sent.`;
  return `${approved} Slack did not confirm the message, so it may or may not have arrived. Check ${channel} before you write again.`;
}

/** What the investigation found. */
export function causeText(finding) {
  if (!finding) return 'Not investigated yet.';
  return finding.causeFound ? finding.cause : 'Cause not found.';
}
