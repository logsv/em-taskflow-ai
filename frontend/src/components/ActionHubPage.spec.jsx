import React from 'react';
import { readFileSync } from 'node:fs';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import ActionHubPage, { auditAreas, auditTriggerLabel } from './ActionHubPage.jsx';

const PR = {
  id: 'act_pr_131', title: 'Stalled PR #131', description: 'PR has been open for 50 hours (target is under 24 hours).',
  category: 'DELIVERY', severity: 'CRITICAL', status: 'PENDING', assigneeName: 'sam', createdAt: '2026-12-22T08:00:00Z',
  suggestedAction: 'Open the PR and check what blocks it: conflicts, failing checks or a missing review.',
  externalReference: { source: 'github', id: '#131', url: 'https://github.com/o/r/pull/131' },
};
const SOP = {
  complianceScore: 0, totalRules: 2, checkedRules: 1,
  rules: [
    { id: 'BASELINE-REVIEW-SLA', category: 'Code Review', title: 'Review SLA', status: 'WARN', details: '1 stalled', impact: 'Medium', lastChecked: '2026-12-22T08:00:00Z' },
    { id: 'BASELINE-SECURITY', category: 'Security', title: 'Secret masking', status: 'NOT_CHECKED', details: 'Not automatically verifiable', impact: 'High', lastChecked: null },
  ],
};

let writes;
let failWrites;

beforeEach(() => {
  writes = [];
  failWrites = null;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (init.method) {
      writes.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
      return failWrites ? reply({ error: failWrites }, 400) : reply({ success: true });
    }
    if (url.includes('/actions/summary')) return reply({ healthScore: 90, summary: {}, metrics: {} });
    if (url.includes('/audit-runs')) return reply({ runs: [] });
    if (url.includes('/sop/compliance')) return reply(SOP);
    if (url.includes('/team/owner')) return reply({ owner: { id: 'mem_1', displayName: 'Priya' } });
    if (url.includes('/admin/team')) return reply({ members: [] });
    if (url.includes('/slack/channels')) return reply({ channels: [] });
    return reply({ items: [PR] });
  });
});
afterEach(() => vi.restoreAllMocks());

const renderHub = async () => {
  render(<ActionHubPage onBackToChat={() => {}} onOpenAdmin={() => {}} />);
  await screen.findByRole('button', { name: `Inspect action details: ${PR.title}` });
};
const openDrawer = () => {
  fireEvent.click(screen.getByRole('button', { name: `Inspect action details: ${PR.title}` }));
  return within(screen.getByRole('dialog', { name: PR.title }));
};
const startBulkDismiss = () => {
  fireEvent.click(screen.getByRole('checkbox', { name: `Select action ${PR.title}` }));
  fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Dismiss' }));
};

describe('ActionHubPage', () => {
  it('keeps the tab bar from shrinking (it collapsed to 1px)', () => {
    const css = readFileSync('src/components/ActionHubPage.css', 'utf8');
    expect(css.match(/\.action-hub-tabs \{[^}]*\}/)[0]).toContain('flex-shrink: 0');
  });

  it('resolves from the drawer in one step and saves the notes', async () => {
    await renderHub();
    const drawer = openDrawer();
    fireEvent.click(drawer.getByRole('button', { name: 'Mark Resolved' }));
    fireEvent.change(drawer.getByRole('textbox'), { target: { value: 'Merged after rebase' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Confirm Resolution' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: PR.title })).toBeNull());
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain('/actions/act_pr_131');
    expect(writes[0].body).toMatchObject({ status: 'COMPLETED', resolutionNotes: 'Merged after rebase', completedBy: 'Priya' });
    expect(screen.queryByLabelText(/Resolution Notes/)).toBeNull();
  });

  it('keeps the drawer and notes open when saving fails', async () => {
    failWrites = 'Database unavailable';
    await renderHub();
    const drawer = openDrawer();
    fireEvent.click(drawer.getByRole('button', { name: 'Mark Resolved' }));
    fireEvent.change(drawer.getByRole('textbox'), { target: { value: 'Merged' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Confirm Resolution' }));
    expect((await drawer.findByRole('alert')).textContent).toBe('Database unavailable');
    expect(drawer.getByRole('textbox').value).toBe('Merged');
  });

  it('asks for one reason before a bulk dismiss and sends it', async () => {
    await renderHub();
    startBulkDismiss();
    expect(writes).toHaveLength(0);
    const confirm = screen.getByRole('button', { name: 'Confirm Dismiss' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Reason for dismissing/), { target: { value: 'Handled in planning' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
    expect(writes[0].url).toContain('/actions/batch');
    expect(writes[0].body).toMatchObject({ actionIds: ['act_pr_131'], status: 'DISMISSED', dismissedReason: 'Handled in planning' });
  });

  it('shows the error and keeps the selection when a bulk change fails', async () => {
    failWrites = 'Not allowed';
    await renderHub();
    startBulkDismiss();
    fireEvent.change(screen.getByLabelText(/Reason for dismissing/), { target: { value: 'Handled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Dismiss' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Not allowed');
    expect(screen.getByRole('toolbar')).toBeInTheDocument();
  });

  it('opens a stalled PR instead of pinging its author', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await renderHub();
    expect(screen.queryByText(/Ping @/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Open PR' })[0]);
    expect(open).toHaveBeenCalledWith(PR.externalReference.url, '_blank', 'noopener,noreferrer');
    expect(writes).toHaveLength(0);
  });

  it('shows unchecked SOP rules as "Not checked", not as warnings', async () => {
    await renderHub();
    expect(screen.getByText(/SOP: 0 of 1 checked passed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /SOP & Architecture Matrix/ }));
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(screen.getAllByText('Not checked')).toHaveLength(1);
    expect(screen.getAllByText('⚠️ WARN')).toHaveLength(1);
    expect(screen.queryByText(/1970/)).toBeNull();
  });
});

describe('audit history labels', () => {
  it('tells scheduled, startup and manual audits apart', () => {
    expect(['CRON_4H', 'STARTUP', 'ADMIN_MANUAL'].map(auditTriggerLabel)).toEqual(['⏱ Scheduled', '🔄 On startup', '⚡ On-Demand']);
  });

  it('marks only the areas that were read as measured', () => {
    const areas = auditAreas({ deliverySummary: { openPrsCount: 0 }, doraSummary: { measured: false }, peopleSummary: { cadenceHealth: null }, sprintOkrSummary: {}, sopSummary: { complianceScore: 0 } });
    expect(areas.map((a) => a.measured)).toEqual([true, false, false, false, true]);
  });
});
