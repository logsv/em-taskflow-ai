/** True when the item names a real person (the audit stores "unassigned" when it found no one). */
export function hasAssignee(item) {
  const name = item?.assigneeName?.trim();
  return !!name && name.toLowerCase() !== 'unassigned';
}

/** Wait/age of an item, read from the finding's description ("... for 35 hours ..."). */
export function ageNote(item) {
  const match = item?.description?.match(/(\d+(?:\.\d+)?\s*(?:hours?|days?))\b/i);
  return match ? `⏱ ${match[1]}` : null;
}
