import { apiFetch } from '../../services/apiClient.js';

const POLL_MS = 1500;
const MAX_WAIT_MS = 120000;
const STILL_GOING = ['RUNNING', 'UNKNOWN'];

/**
 * Resolve when the audit a trigger call started has finished. An audit that ran in-process is
 * already done and has no workflow ID. Throws when the audit fails or takes too long.
 */
export async function waitForAudit(workflowId, { pollMs = POLL_MS, maxWaitMs = MAX_WAIT_MS } = {}) {
  if (!workflowId) return;
  const giveUpAt = Date.now() + maxWaitMs;
  while (Date.now() < giveUpAt) {
    const res = await apiFetch(`/actions/audit/status/${encodeURIComponent(workflowId)}`);
    const { status } = res.ok ? await res.json() : {};
    if (status?.status === 'COMPLETED') return;
    if (status?.status && !STILL_GOING.includes(status.status)) throw new Error(status.error || `audit ended as ${status.status}`);
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
  }
  throw new Error('the audit is still running; reload the page later to see its results');
}
