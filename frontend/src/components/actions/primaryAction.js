/** True when the item names a real person (the audit stores "unassigned" when it found no one). */
export function hasAssignee(item) {
  const name = item?.assigneeName?.trim();
  return !!name && name.toLowerCase() !== 'unassigned';
}

/** Wait/age shown on a card, read from the finding's description ("... for 35 hours ..."). */
export function ageNote(item) {
  const match = item?.description?.match(/(\d+(?:\.\d+)?\s*(?:hours?|days?))\b/i);
  return match ? `⏱ ${match[1]}` : null;
}

/**
 * The one main button of an action item: { kind, label, icon }.
 * An open pull request is opened, not pinged: the stored assignee is its author, not a reviewer.
 */
export function primaryAction(item) {
  if (item.status === 'COMPLETED' || item.status === 'DISMISSED' || item.status === 'SNOOZED') {
    return { kind: 'inspect', label: 'View details', icon: '👁️' };
  }
  if (item.externalReference?.source === 'github' && item.externalReference.url) {
    return { kind: 'open', label: 'Open PR', icon: '🔗' };
  }
  if (/ping|slack|nudge/i.test(item.suggestedAction || '') && hasAssignee(item)) {
    return { kind: 'nudge', label: `Ping @${item.assigneeName.trim().split(' ')[0]}`, icon: '💬' };
  }
  if (item.status === 'IN_PROGRESS') return { kind: 'complete', label: 'Mark Done', icon: '✅' };
  return { kind: 'start', label: 'Start Progress', icon: '⏳' };
}

/** Run the main button of an item with the page's handlers. */
export function runPrimaryAction(item, { onInspect, onNudge, onUpdateStatus }) {
  const { kind } = primaryAction(item);
  if (kind === 'open') window.open(item.externalReference.url, '_blank', 'noopener,noreferrer');
  else if (kind === 'nudge') onNudge(item);
  else if (kind === 'start') onUpdateStatus(item, 'IN_PROGRESS');
  else if (kind === 'complete') onUpdateStatus(item, 'COMPLETED');
  else onInspect(item);
}
