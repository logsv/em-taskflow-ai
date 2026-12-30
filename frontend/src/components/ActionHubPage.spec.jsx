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
const RISK = {
  id: 7, rule: 'stalled_pr', ruleTitle: 'Stalled pull request', ruleText: 'Open for more than 24 hours', recordId: '#140', title: 'Retry uploads',
  recordUrl: 'https://github.com/o/r/pull/140', ownerName: 'Alex', description: 'Open for 40 hours: it has no reviewer.', readAt: '2026-12-29T08:00:00Z', checkedAt: '2026-12-29T08:00:00Z',
  outcome: 'STILL_OPEN', clearedAt: null, workflowId: 'risk-nudge-7', channel: '#team', decision: null,
  finding: { causeFound: true, cause: 'No reviewer was asked', records: [{ id: '#140', url: 'https://github.com/o/r/pull/140' }], unread: [], nextStep: 'Ask Sam for a review' },
  draftMessage: '*Stalled:* <https://github.com/o/r/pull/140|#140> needs a &lt;review&gt;',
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
let risks; // null: the read fails
let items;
let onAnswer; // what the workflow stores after a decision

beforeEach(() => {
  writes = [];
  failWrites = null;
  risks = [];
  items = [PR];
  onAnswer = null;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (init.method) {
      writes.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
      if (failWrites) return reply({ error: failWrites }, 400);
      if (onAnswer) risks = risks.map((r) => ({ ...r, ...onAnswer }));
      return reply({ success: true });
    }
    if (url.includes('/actions/summary')) return reply({ healthScore: 90, summary: {}, metrics: {} });
    if (url.includes('/admin/risks')) return risks ? reply({ risks }) : reply({ error: 'database down' }, 500);
    if (url.includes('/audit-runs')) return reply({ runs: [] });
    if (url.includes('/sop/compliance')) return reply(SOP);
    if (url.includes('/team/owner')) return reply({ owner: { id: 'mem_1', displayName: 'Priya' } });
    if (url.includes('/admin/team')) return reply({ members: [] });
    if (url.includes('/slack/channels')) return reply({ channels: [{ id: 'C1', name: 'other' }] });
    return items ? reply({ items, summary: { total: items.length } }) : reply({ error: 'database down' }, 500);
  });
});
afterEach(() => vi.restoreAllMocks());

const renderHub = async () => {
  render(<ActionHubPage onBackToChat={() => {}} onOpenAdmin={() => {}} />);
  await screen.findByRole('button', { name: `Details: ${PR.title}` });
};
const openDrawer = () => {
  fireEvent.click(screen.getByRole('button', { name: `Details: ${PR.title}` }));
  return within(screen.getByRole('dialog', { name: PR.title }));
};
const riskCard = async () => within(await screen.findByRole('article', { name: 'Stalled pull request: Retry uploads' }));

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

  it('explains an item only with what the audit stored, not with a guess from its category', async () => {
    items = [{ ...PR, title: 'Overdue ticket E-1', description: 'Due 2 days ago.', externalReference: { source: 'jira', id: 'E-1', url: 'https://j/browse/E-1' } }];
    render(<ActionHubPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Details: Overdue ticket E-1' }));
    const drawer = within(screen.getByRole('dialog', { name: 'Overdue ticket E-1' }));
    expect(drawer.getByText('Jira')).toBeInTheDocument();
    expect(drawer.queryByText(/pull request/i)).toBeNull();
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

  it('asks for a reason before an item is dismissed, and keeps it when saving fails', async () => {
    failWrites = 'Not allowed';
    await renderHub();
    fireEvent.click(screen.getByRole('button', { name: `Dismiss: ${PR.title}` }));
    const confirm = screen.getByRole('button', { name: 'Confirm Dismiss' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Reason for dismissing/), { target: { value: 'Handled in planning' } });
    fireEvent.click(confirm);
    expect((await screen.findByRole('alert')).textContent).toBe('Not allowed');
    expect(writes).toEqual([{ url: expect.stringContaining('/actions/act_pr_131'), method: 'PATCH', body: { status: 'DISMISSED', dismissedReason: 'Handled in planning' } }]);
  });

  it('shows a waiting risk with its evidence, and the message as Slack will show it', async () => {
    risks = [RISK];
    render(<ActionHubPage />);
    const card = await riskCard();
    for (const text of ['Open for 40 hours: it has no reviewer.', 'Open for more than 24 hours', 'No reviewer was asked', 'Ask Sam for a review', 'Message to #team']) {
      expect(card.getByText(text)).toBeInTheDocument();
    }
    expect(card.getByText(/needs a <review>/)).toBeInTheDocument();
    expect(card.getAllByRole('link', { name: '#140' })[0]).toHaveAttribute('href', RISK.recordUrl);
  });

  it('sends the edited text to the chosen channel once, and shows the result', async () => {
    risks = [RISK];
    onAnswer = { decision: 'EDITED', decidedBy: 'Priya', nudgeStatus: 'SENT', channel: '#other', sentMessage: 'Please review', decidedAt: '2026-12-29T09:00:00Z' };
    render(<ActionHubPage />);
    const card = await riskCard();
    fireEvent.click(card.getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(card.getByRole('option', { name: '#other' })).toBeInTheDocument());
    fireEvent.change(card.getByLabelText('Channel'), { target: { value: '#other' } });
    fireEvent.change(card.getByLabelText('Text'), { target: { value: 'Please review' } });
    const send = card.getByRole('button', { name: 'Send to #other' });
    fireEvent.click(send);
    fireEvent.click(send);
    expect(await screen.findByText(/Edited and approved by Priya. Sent to #other./)).toBeInTheDocument();
    expect(writes).toEqual([{ url: expect.stringContaining('/slack-post/approve'), method: 'POST', body: { workflowId: 'risk-nudge-7', approver: 'Priya', modifiedMessage: 'Please review', targetChannel: '#other' } }]);
    expect(screen.queryByRole('button', { name: /Send to #/ })).toBeNull();
  });

  it('dismisses a proposal without sending anything', async () => {
    risks = [RISK];
    onAnswer = { decision: 'REJECTED', decidedBy: 'Priya', nudgeStatus: 'NOT_SENT', decidedAt: '2026-12-29T09:00:00Z' };
    render(<ActionHubPage />);
    fireEvent.click((await riskCard()).getByRole('button', { name: 'Dismiss, send nothing' }));
    expect(await screen.findByText(/Dismissed by Priya. Nothing was sent./)).toBeInTheDocument();
    expect(writes[0].url).toContain('/slack-post/reject');
  });

  it('says why a decision was not delivered, and lets the manager try again', async () => {
    risks = [RISK];
    failWrites = 'Temporal is not running, so your decision was not delivered and nothing was sent.';
    render(<ActionHubPage />);
    const card = await riskCard();
    fireEvent.click(card.getByRole('button', { name: 'Send to #team' }));
    expect((await card.findByRole('alert')).textContent).toBe(failWrites);
    expect(card.getByRole('button', { name: 'Send to #team' })).toBeEnabled();
  });

  it('never shows a failed read as an empty inbox', async () => {
    risks = null;
    items = null;
    render(<ActionHubPage />);
    expect(await screen.findAllByText(/This list could not be read/)).toHaveLength(2);
    expect(screen.queryByText('Nothing waits for your decision.')).toBeNull();
    expect(screen.queryByText('No open action items.')).toBeNull();
    risks = [];
    items = [];
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
    expect(await screen.findByText('Nothing waits for your decision.')).toBeInTheDocument();
    expect(await screen.findByText('No open action items.')).toBeInTheDocument();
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
