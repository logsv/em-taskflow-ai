import { describe, it, expect, vi, afterEach } from 'vitest';
import { waitForAudit } from './waitForAudit.js';

const answer = (...statuses) => {
  const spy = vi.spyOn(globalThis, 'fetch');
  for (const status of statuses) spy.mockResolvedValueOnce({ ok: true, json: async () => ({ status }) });
  return spy;
};
afterEach(() => vi.restoreAllMocks());

describe('waitForAudit', () => {
  it('returns only once the workflow has completed', async () => {
    const spy = answer({ status: 'RUNNING' }, null, { status: 'COMPLETED' });
    await waitForAudit('wf', { pollMs: 1 });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('reports why an audit failed', async () => {
    answer({ status: 'FAILED', error: 'database is down' });
    await expect(waitForAudit('wf', { pollMs: 1 })).rejects.toThrow('database is down');
  });

  it('does not poll for an audit that ran in-process', async () => {
    const spy = answer();
    await waitForAudit(undefined);
    expect(spy).not.toHaveBeenCalled();
  });
});
