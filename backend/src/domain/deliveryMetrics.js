/**
 * Delivery figures the audit works out from GitHub incident issues, reviews and merged diffs.
 * Pure functions: a figure without data behind it is null, never a default.
 */
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const CHURN_DAYS = 21;
const GENERATED_FILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|[^/]+\.lock|[^/]+\.min\.(js|css)|[^/]+\.snap)$/;
const round = (n, digits = 2) => Number(n.toFixed(digits));
const mean = (values) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : null);

/**
 * An incident lasts from the time its issue is opened until it is closed.
 * MTTR averages the incidents resolved in the window. Availability is the share of the window
 * with no incident open; overlapping incidents count once.
 */
export function measureIncidents(incidents, days, now = Date.now()) {
  const since = now - days * DAY_MS;
  const spans = incidents
    .map((i) => ({ start: new Date(i.created_at).getTime(), end: i.closed_at ? new Date(i.closed_at).getTime() : null }))
    .filter((s) => s.end === null || s.end >= since)
    .sort((a, b) => a.start - b.start);
  let down = 0;
  let coveredUntil = since;
  for (const s of spans) {
    const end = Math.min(s.end ?? now, now);
    down += Math.max(0, end - Math.max(s.start, coveredUntil));
    coveredUntil = Math.max(coveredUntil, end);
  }
  return {
    incidents: spans.length,
    mttrHours: mean(spans.filter((s) => s.end !== null).map((s) => (s.end - s.start) / HOUR_MS)),
    availabilityPct: round((1 - down / (days * DAY_MS)) * 100),
  };
}

/** Average hours from opening a pull request to its first review by another person (bots excluded). */
export function measureReviewHours(pulls) {
  return mean(pulls.map((pr) => {
    const reviews = (pr.reviews?.nodes || [])
      .filter((r) => r.submittedAt && r.author?.__typename !== 'Bot' && r.author?.login !== pr.author?.login)
      .map((r) => new Date(r.submittedAt).getTime());
    return reviews.length ? (Math.min(...reviews) - new Date(pr.createdAt).getTime()) / HOUR_MS : null;
  }).filter((h) => h !== null));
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
