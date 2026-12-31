import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import PersonPage, { agendaText } from './PersonPage';

afterEach(() => vi.restoreAllMocks());

const ok = (items = []) => ({ status: 'ok', items });
const person = (over = {}) => ({
  person: { id: 'mem_ana', displayName: 'Ana', currentLevel: null, targetLevel: null, isOwner: false },
  pullRequests: ok(), tickets: ok(), actions: ok(), oneOnOnes: { status: 'ok', lastAt: null, nextAt: null, daysBack: 45, daysAhead: 14 }, agenda: [], ...over,
});
const show = (body, res = { ok: true }) => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ...res, json: async () => body });
  render(<PersonPage personId="mem_ana" onBack={() => {}} />);
  return spy;
};
const region = (name) => within(screen.getByRole('region', { name }));

describe('Person page', () => {
  it('shows the agenda with its evidence, and the 1:1 dates', async () => {
    const spy = show(person({
      agenda: [{ topic: 'Unblock E-3: Pay', why: 'Blocked: it is flagged.', url: 'https://j/E-3' }],
      oneOnOnes: { status: 'ok', lastAt: '2026-12-16T09:00:00Z', nextAt: null, daysBack: 45, daysAhead: 14 },
    }));
    expect(await screen.findByText('Unblock E-3: Pay')).toHaveAttribute('href', 'https://j/E-3');
    expect(screen.getByText('Blocked: it is flagged.')).toBeInTheDocument();
    expect(screen.getByText(/^Last: .*16/)).toBeInTheDocument();
    expect(screen.getByText('Next: none booked in the coming 14 days')).toBeInTheDocument();
    expect(String(spy.mock.calls[0][0])).toBe('/api/v1/people/mem_ana');
  });

  it('says what was not checked instead of "no open work"', async () => {
    const data = person({ tickets: { status: 'not_linked', items: [] }, pullRequests: { status: 'unavailable', items: [] } });
    show(data);
    expect(await screen.findByText('Not checked: add their Jira email in Admin → People.')).toBeInTheDocument();
    expect(region('Open pull requests').getByText('Unavailable: GitHub did not answer.')).toBeInTheDocument();
    expect(region('1:1 agenda').getByText('Not checked: GitHub, Jira.')).toBeInTheDocument();
    expect(agendaText(data)).toContain('Not checked: GitHub, Jira');
  });

  it('shows no agenda for the owner, and an error for an unknown person', async () => {
    show(person({ person: { id: 'me', displayName: 'Me', isOwner: true }, oneOnOnes: { status: 'self' } }));
    expect(await screen.findByText('This is you, so there is no 1:1 to track.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '1:1 agenda' })).toBeNull();
    vi.restoreAllMocks();
    show({ error: 'This person is not on the team roster.' }, { ok: false, status: 404 });
    expect(await screen.findByRole('alert')).toHaveTextContent('not on the team roster');
  });

  const none = { status: 'ok', items: [], more: false };
  const brief = (over = {}) => ({
    points: [{ id: 'E-3', label: 'E-3', url: 'https://j/E-3', text: 'It waits on E-4.' }, { id: 'action 1', label: 'Runbook', url: null, text: 'It is open.' }], considered: 1, unread: [], notChecked: [], since: '2026-12-16T09:00:00Z',
    lastOneOnOne: { status: 'ok', at: '2026-12-16T09:00:00Z' }, finished: { tickets: none, pullRequests: none }, ...over,
  });
  const prepare = async (body, res) => {
    const spy = show(person());
    const button = await screen.findByRole('button', { name: 'Prepare brief' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockResolvedValue({ ok: true, ...res, json: async () => body });
    fireEvent.click(button);
    return spy;
  };

  it('prepares a brief only on request, with links and what was not read', async () => {
    const spy = await prepare(brief({
      unread: ['E-4'], notChecked: ['Merged pull requests'],
      finished: { tickets: { ...none, items: [{ key: 'E-1', title: 'Login', url: 'https://j/E-1' }] }, pullRequests: { status: 'unavailable', items: [] } },
    }));
    expect(await screen.findByRole('link', { name: 'E-3' })).toHaveAttribute('href', 'https://j/E-3');
    expect(screen.getByRole('link', { name: 'Runbook' })).toHaveAttribute('href', '/actions');
    expect(screen.getByRole('link', { name: 'E-1 Login' })).toBeInTheDocument();
    expect(screen.getByText('Not checked: Merged pull requests.')).toBeInTheDocument();
    expect(screen.getByText('Could not be read: E-4.')).toBeInTheDocument();
    expect(spy.mock.calls[1]).toEqual(['/api/v1/people/mem_ana/brief', expect.objectContaining({ method: 'POST' })]);
  });

  it('keeps the rest of the page when the brief fails', async () => {
    await prepare({ error: 'The language model is unavailable.' }, { ok: false, status: 503 });
    expect(await screen.findByRole('alert')).toHaveTextContent('The language model is unavailable.');
    expect(region('1:1 agenda').getByText('No blocked, late or stuck work was found.')).toBeInTheDocument();
  });

  it('does not say there is no work when no point came out', async () => {
    await prepare(brief({ points: [], considered: 2 }));
    expect(await screen.findByText(/No main point came out/)).toBeInTheDocument();
  });
});
