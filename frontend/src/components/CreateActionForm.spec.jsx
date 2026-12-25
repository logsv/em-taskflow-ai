import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import CreateActionForm from './CreateActionForm';

afterEach(() => vi.restoreAllMocks());

const open = (saveAnswer, props = {}) => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => (options?.method === 'POST'
    ? saveAnswer
    : { ok: true, json: async () => ({ members: [{ id: 'm1', displayName: 'Priya', email: 'p@x.io' }] }) }));
  render(<CreateActionForm initialTitle="Assign a reviewer" question="What is blocked?" {...props} />);
  return () => fetchSpy.mock.calls.filter(([, o]) => o?.method === 'POST').map(([url, o]) => [String(url), JSON.parse(o.body)]);
};

describe('Create action from chat', () => {
  it('saves only after the owner confirms, with what they chose', async () => {
    const posts = open({ ok: true, json: async () => ({ success: true }) });
    fireEvent.change(screen.getByLabelText('Owner'), { target: { value: (await screen.findByRole('option', { name: 'Priya' })).value } });
    fireEvent.change(screen.getByLabelText('Due date'), { target: { value: '2026-12-24' } });
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    expect(await screen.findByText('Saved: Assign a reviewer')).toBeInTheDocument();
    expect(posts()).toEqual([['/api/v1/actions', {
      title: 'Assign a reviewer', severity: 'WARNING', source: 'chat', dueDate: '2026-12-24', assigneeName: 'Priya', assigneeEmail: 'p@x.io', description: 'From chat: What is blocked?',
    }]]);
  });

  it('keeps the form and says why when saving fails', async () => {
    open({ ok: false, status: 503, json: async () => ({ error: 'The database is not available.' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: The database is not available.');
    expect(screen.getByLabelText('What needs to happen')).toHaveValue('Assign a reviewer');
    expect(screen.queryByText(/^Saved/)).toBeNull();
  });

  it('cannot save without a title', async () => {
    open({ ok: true, json: async () => ({}) }, { initialTitle: '' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save action' })).toBeDisabled());
  });
});
