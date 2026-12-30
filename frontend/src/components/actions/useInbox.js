import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../services/apiClient.js';
import logger from '../../utils/logger.js';

const ITEM_LIMIT = 1000;
const POLL_MS = 2000;
/** The approval reads the record live and then posts to Slack: each may take 45 seconds. */
const MAX_WAIT_MS = 100000;
const LOADING = { status: 'loading', items: [] };

async function readJson(path) {
  const res = await apiFetch(path);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
  return data;
}

/** One source of the inbox. A failed read is an error, never an empty list. */
async function readSource(name, path, pick) {
  try {
    return { status: 'ok', ...pick(await readJson(path)) };
  } catch (err) {
    logger.warn('Failed to load part of the inbox', { source: name, error: err.message });
    return { status: 'error', items: [] };
  }
}

const readRisks = () => readSource('risks', '/admin/risks', (data) => ({ items: data.risks }));
const readItems = () => readSource('items', `/actions?limit=${ITEM_LIMIT}`, (data) => ({ items: data.items, total: data.summary?.total }));

/** Risks and action items for the inbox. The two load, and fail, on their own. */
export function useInbox() {
  const [risks, setRisks] = useState(LOADING);
  const [items, setItems] = useState(LOADING);

  const reload = useCallback(async () => {
    await Promise.all([readRisks().then(setRisks), readItems().then(setItems)]);
  }, []);
  useEffect(() => { reload(); }, [reload]);

  /**
   * Approve (with the text and channel shown) or dismiss a proposed nudge, and wait for its result.
   * @returns {Promise<string|null>} what went wrong, or null when the result is in the inbox
   */
  const answer = useCallback(async (risk, { approve, message, channel, approver }) => {
    try {
      const res = await apiFetch(`/admin/temporal/slack-post/${approve ? 'approve' : 'reject'}`, {
        method: 'POST',
        body: JSON.stringify({ workflowId: risk.workflowId, approver, ...(approve ? { modifiedMessage: message, targetChannel: channel } : {}) }),
      });
      if (!res.ok) {
        const { error } = await res.json().catch(() => ({}));
        setRisks(await readRisks());
        return error || `The server answered ${res.status}`;
      }
    } catch (err) {
      logger.error('Failed to answer a proposed nudge', { error: err.message });
      return 'The server did not answer, so it is not known whether your decision arrived. Refresh to check.';
    }
    const giveUpAt = Date.now() + MAX_WAIT_MS;
    while (Date.now() < giveUpAt) {
      const latest = await readRisks();
      if (latest.items.find((r) => r.id === risk.id)?.decision) {
        setRisks(latest);
        return null;
      }
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
    }
    return 'Your decision was received, but there is no result yet. Refresh later to see it.';
  }, []);

  return { risks, items, reload, answer };
}
