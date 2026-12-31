import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SpaceHealth from './SpaceHealth.jsx';

afterEach(() => vi.restoreAllMocks());

const health = (over = {}) => ({
  readAt: '2026-12-31T08:00:00Z', scope: 'Jira project EN', checked: 12, gaps: [],
  problems: [
    { key: 'overdue', label: 'Overdue', rule: 'The due date has passed', count: 1, checked: 12, items: [{ label: 'EN-1 Pay', url: 'https://j/EN-1' }] },
    { key: 'no_estimate', label: 'No estimate', rule: 'No story points', count: null, checked: 0, items: [] },
  ],
  points: [{ id: 'EN-1', label: 'EN-1', url: 'https://j/EN-1', text: 'It is 11 days late.' }], ...over,
});
const checkJira = (body, res = { ok: true }) => {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ...res, json: async () => body });
  render(<SpaceHealth />);
  expect(spy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check Jira' }));
  return spy;
};

describe('Space health', () => {
  it('checks on request and links the main points, the counts and what was not covered', async () => {
    const spy = checkJira(health({ gaps: ['Estimates were not checked.'] }));
    expect(await screen.findByRole('link', { name: 'EN-1' })).toHaveAttribute('href', 'https://j/EN-1');
    expect(screen.getByText('Overdue: 1 of 12')).toBeInTheDocument();
    expect(screen.getByText('No estimate: not checked')).toBeInTheDocument();
    expect(screen.getByText('Estimates were not checked.')).toBeInTheDocument();
    expect(spy.mock.calls[0][0]).toBe('/api/v1/space-health/jira');
  });

  it('keeps the counts when the model gave no answer', async () => {
    checkJira(health({ points: null }));
    expect(await screen.findByText(/The local model gave no answer/)).toBeInTheDocument();
    expect(screen.getByText('Overdue: 1 of 12')).toBeInTheDocument();
  });

  it('shows an error, not an empty result', async () => {
    checkJira({ error: 'Jira is not connected.' }, { ok: false, status: 503 });
    expect(await screen.findByRole('alert')).toHaveTextContent('Jira is not connected.');
    expect(screen.queryByText(/No problem was found/)).toBeNull();
  });

  it('finds a Notion page first, then checks the chosen one', async () => {
    const replies = [{ pages: [{ id: 'p1', title: 'Team' }] }, health({ scope: '"Team" with what is under it' })];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({ ok: true, json: async () => replies.shift() }));
    render(<SpaceHealth />);
    fireEvent.change(screen.getByLabelText('Top page of the section'), { target: { value: 'my team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find page' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check Team' }));
    expect(await screen.findByText(/"Team" with what is under it/)).toBeInTheDocument();
    expect(spy.mock.calls[0][0]).toBe('/api/v1/space-health/notion/pages?query=my%20team');
    expect(spy.mock.calls[1]).toEqual(['/api/v1/space-health/notion', expect.objectContaining({ method: 'POST', body: '{"pageId":"p1"}' })]);
  });
});
