import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { GroupedActionList, groupActions } from './GroupedActionList';
import { ActionCard } from './ActionCard';
import { ActionHubHeader, formatLastAudit } from './ActionHubHeader';

const pr = (n, extra = {}) => ({
  id: `act_pr_${n}`, title: `Stalled PR #${n}`, status: 'PENDING', severity: 'WARNING', category: 'DELIVERY',
  suggestedAction: 'Request a reviewer', assigneeName: 'logsv',
  externalReference: { source: 'github', url: `https://github.com/a/b/pull/${n}` }, ...extra,
});

describe('groupActions', () => {
  it('puts items with the same cause and status in one group, open items first', () => {
    const groups = groupActions([
      pr(1, { status: 'COMPLETED' }),
      pr(2), pr(3), pr(4),
      { id: 'act_1on1_sam', status: 'PENDING', title: 'Overdue 1-on-1 Sync: Sam' },
    ]);
    expect(groups[0]).toEqual(expect.objectContaining({ label: '3 PRs waiting over 24h for review' }));
    expect(groups[0].items.map((i) => i.id)).toEqual(['act_pr_2', 'act_pr_3', 'act_pr_4']);
    // A cause with one item has no group label: it shows as its own card.
    expect(groups[1].label).toBeNull();
    expect(groups.at(-1).items[0].status).toBe('COMPLETED');
  });
});

describe('GroupedActionList', () => {
  it('shows one row for a shared cause and reveals the items on demand', () => {
    render(<GroupedActionList items={[pr(1), pr(2), pr(3)]} renderCard={(i) => <div key={i.id}>{i.title}</div>} />);
    expect(screen.getByText('3 PRs waiting over 24h for review')).toBeInTheDocument();
    expect(screen.queryByText('Stalled PR #1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Show 3/ }));
    expect(screen.getByText('Stalled PR #1')).toBeInTheDocument();
  });
});

describe('ActionCard next step', () => {
  it('opens the PR when nobody was asked to review it', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const onUpdateStatus = vi.fn();
    render(<ActionCard item={pr(7)} onInspect={() => {}} onUpdateStatus={onUpdateStatus} onNudge={() => {}} />);
    fireEvent.click(document.querySelector('.ah-kcard-footer-right button'));
    expect(document.querySelector('.ah-kcard-footer-right button')).toHaveTextContent('Request a reviewer');
    expect(open).toHaveBeenCalledWith('https://github.com/a/b/pull/7', '_blank', 'noopener,noreferrer');
    expect(onUpdateStatus).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('nudges the reviewer the PR is waiting on', () => {
    const onNudge = vi.fn();
    render(<ActionCard item={pr(8, { suggestedAction: 'Nudge @priya', assigneeName: 'priya' })} onInspect={() => {}} onUpdateStatus={() => {}} onNudge={onNudge} />);
    expect(document.querySelector('.ah-kcard-footer-right button')).toHaveTextContent('Nudge @priya');
    fireEvent.click(document.querySelector('.ah-kcard-footer-right button'));
    expect(onNudge).toHaveBeenCalled();
    expect(screen.queryByText(/Ping @logsv/)).toBeNull();
  });
});

describe('Today header', () => {
  it('says when the last audit ran and the score, or that there is not enough data', () => {
    const { rerender } = render(<ActionHubHeader lastAuditAt={new Date(Date.now() - 2 * 3600000).toISOString()} healthScore={72} onTriggerAudit={() => {}} onSendToSlack={() => {}} onOpenWeeklyBrief={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByText('Last audit 2h ago · Health 72/100')).toBeInTheDocument();
    rerender(<ActionHubHeader lastAuditAt={null} healthScore={null} onTriggerAudit={() => {}} onSendToSlack={() => {}} onOpenWeeklyBrief={() => {}} />);
    expect(screen.getByText('No audit yet · Health: not enough data')).toBeInTheDocument();
    expect(screen.queryByText(/Next audit/)).toBeNull();
  });

  it('has one primary button', () => {
    const { container } = render(<ActionHubHeader onTriggerAudit={() => {}} onSendToSlack={() => {}} onOpenWeeklyBrief={() => {}} />);
    expect(container.querySelectorAll('.ah-btn-primary')).toHaveLength(1);
  });

  it('formats the last audit time from its timestamp only', () => {
    expect(formatLastAudit(undefined)).toBe('No audit yet');
    expect(formatLastAudit(new Date().toISOString())).toBe('Last audit just now');
  });
});
