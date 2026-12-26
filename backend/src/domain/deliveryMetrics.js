/**
 * Delivery figures the audit works out from incidents, reviews and merged diffs.
 * Pure functions: a figure without data behind it is null, never a default.
 */
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const CHURN_DAYS = 21;
const GENERATED_FILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|[^/]+\.lock|[^/]+\.min\.(js|css)|[^/]+\.snap)$/;
const round = (n, digits = 2) => Number(n.toFixed(digits));
const mean = (values) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null);

/**
 * Mean hours to recover, over the incidents and outages that ended in the window. An outage that
 * overlaps a logged incident is the same event and counts once.
 * @param {Array<{ start: string, end: string|null }>} incidents
 * @param {Array<{ start: string, end: string|null }>} outages
 */
export function measureMttrHours(incidents, outages, days, now = Date.now()) {
  const since = now - days * DAY_MS;
  const span = (i) => ({ start: new Date(i.start).getTime(), end: i.end ? new Date(i.end).getTime() : null });
  const logged = incidents.map(span);
  const unlogged = outages.map(span).filter((o) => !logged.some((i) => i.start <= (o.end ?? now) && o.start <= (i.end ?? now)));
  return mean([...logged, ...unlogged].filter((s) => s.end !== null && s.end >= since).map((s) => (s.end - s.start) / HOUR_MS));
}

/**
 * Average hours from opening a pull request to its first review, by anyone but a bot. Without a
 * review, a merge by the author or a team member ends it: they looked at the change and took it.
 * @param {any[]} pulls GraphQL nodes
 * @param {Set<string>} teamLogins lower-case GitHub usernames
 * @returns {{ hours: number|null, reviewed: number, byMerge: number }}
 */
export function measureReviewHours(pulls, teamLogins = new Set()) {
  let byMerge = 0;
  const hours = [];
  for (const pr of pulls) {
    const reviews = (pr.reviews?.nodes || [])
      .filter((r) => r.submittedAt && r.author?.__typename !== 'Bot')
      .map((r) => new Date(r.submittedAt).getTime());
    const merger = pr.mergedBy?.login;
    let end = reviews.length ? Math.min(...reviews) : null;
    if (end === null && merger && (merger === pr.author?.login || teamLogins.has(merger.toLowerCase()))) {
      end = new Date(pr.mergedAt).getTime();
      byMerge += 1;
    }
    if (end !== null) hours.push((end - new Date(pr.createdAt).getTime()) / HOUR_MS);
  }
  return { hours: mean(hours), reviewed: hours.length, byMerge };
}

/** Lines a patch adds and removes. Lines without a word (brackets, blanks) say nothing about rework. */
function changedLines(patch) {
  const net = new Map();
  for (const line of patch.split('\n')) {
    const sign = line[0] === '+' ? 1 : line[0] === '-' ? -1 : 0;
    const text = line.slice(1).trim();
    // A line removed and added again in the same file has moved: it nets out to zero.
    if (sign && /\w{2}/.test(text)) net.set(text, (net.get(text) || 0) + sign);
  }
  return net;
}

/**
 * Share of the lines added in the window that a later pull request removed or rewrote within 21
 * days. Lines are matched by file and text. Generated files are left out, and so are files whose
 * diff GitHub does not send (binary or very large).
 * @param {Array<{ merged_at: string, files: Array<{ filename: string, previous_filename?: string, patch?: string }> }>} pulls
 */
export function measureChurnPct(pulls) {
  const added = new Map();
  let total = 0;
  let reworked = 0;
  for (const pr of [...pulls].sort((a, b) => new Date(a.merged_at) - new Date(b.merged_at))) {
    const at = new Date(pr.merged_at).getTime();
    const files = pr.files
      .filter((f) => f.patch && !GENERATED_FILE.test(f.filename))
      .map((f) => ({ ...f, lines: [...changedLines(f.patch)] }));
    for (const f of files) {
      for (const [text, count] of f.lines) {
        const times = added.get(`${f.previous_filename || f.filename}\0${text}`) || [];
        for (let i = count; i < 0 && times.length; i += 1) {
          if (at - times.pop() <= CHURN_DAYS * DAY_MS) reworked += 1;
        }
      }
    }
    for (const f of files) {
      for (const [text, count] of f.lines) {
        if (count <= 0) continue;
        const key = `${f.filename}\0${text}`;
        added.set(key, [...(added.get(key) || []), ...Array(count).fill(at)]);
        total += count;
      }
    }
  }
  return total ? round((reworked / total) * 100) : null;
}
