import React from 'react';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import TodayPage, { dayBounds, openFor } from './TodayPage';

afterEach(() => vi.restoreAllMocks());

const EMPTY = { status: 'ok', items: [] };
const show = (answers = {}, props = {}) => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const source = String(url).split('/today/')[1].split('?')[0];
    const answer = answers[source] ?? EMPTY;
    if (answer instanceof Error) throw answer;
    return { ok: true, json: async () => answer };
  });
  render(<TodayPage {...props} />);
  return fetchSpy;
};
const region = (name) => screen.getByRole('region', { name });

describe('My Day', () => {
  it('shows what needs the owner, with the reason and the next step', async () => {
    show({
      'pull-requests': { status: 'ok', items: [{ number: 131, title: 'Embeddings', url: 'https://github.com/o/r/pull/131', relation: 'mine', openHours: 140, reasons: ['has merge conflicts'], nextStep: 'Resolve the conflicts with main.' }] },
      tickets: { status: 'ok', total: 12, more: false, items: [{ key: 'E-3', summary: 'Pay', url: null, kind: 'BLOCKED', reasons: ['Blocked: it is flagged.'] }] },
      todos: { status: 'ok', items: [{ text: 'Plan Q1' }], done: 3, page: { title: 'Todo: 16 Jan', url: 'https://notion.so/p', editedAt: null } },
    });
    expect(await screen.findByText('#131 Embeddings')).toHaveAttribute('href', 'https://github.com/o/r/pull/131');
    expect(screen.getByText('Open 5 days, has merge conflicts. Resolve the conflicts with main.')).toBeInTheDocument();
    expect(await screen.findByText('Showing 1 of 12, most urgent first.')).toBeInTheDocument();
    expect(await screen.findByText('Todo: 16 Jan')).toHaveAttribute('href', 'https://notion.so/p');
  });

  it('keeps a failed or unconnected source apart from an empty one', async () => {
    const onOpenAdmin = vi.fn();
    show({ tickets: { status: 'unavailable', items: [] }, meetings: { status: 'not_connected', items: [] }, 'pull-requests': new Error('offline') }, { onOpenAdmin });
    expect(await screen.findByText('Unavailable: Jira did not answer. Refresh to try again.')).toBeInTheDocument();
    expect(await screen.findByText('Unavailable: GitHub did not answer. Refresh to try again.')).toBeInTheDocument();
    expect(screen.queryByText('No open ticket is assigned to you.')).toBeNull();
    fireEvent.click(within(region('Meetings today')).getByRole('button', { name: 'Connect it' }));
    expect(onOpenAdmin).toHaveBeenCalled();
    expect(await screen.findByText('No open action items.')).toBeInTheDocument();
  });

  it('says when only part of the tickets could be read', async () => {
    show({ tickets: { status: 'ok', total: 100, more: true, note: 'Jira stopped answering partway, so some tickets are missing.', items: [{ key: 'E-1', summary: 'Pay', url: null, kind: null, reasons: [] }] } });
    expect(await screen.findByText('Showing 1 of 100 or more, most urgent first. Jira stopped answering partway, so some tickets are missing.')).toBeInTheDocument();
  });

  it('never links to an address that is not a web page', async () => {
    show({ meetings: { status: 'ok', items: [{ id: 'e', summary: 'Sync', start: '2026-12-22', allDay: true, people: 0, url: 'javascript:alert(1)' }] } });
    expect((await screen.findByText('Sync')).closest('a')).toBeNull();
  });

  it('asks for the local calendar day, and reads everything again on refresh', async () => {
    const fetchSpy = show();
    await screen.findByText('No meetings today.');
    const url = new URL(String(fetchSpy.mock.calls.find(([u]) => String(u).includes('meetings'))[0]), 'http://x');
    expect(new Date(url.searchParams.get('start')).getHours()).toBe(0);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(10));
  });

  it('formats days and durations', () => {
    const { start, end } = dayBounds(new Date(2026, 11, 22, 23, 59));
    expect(new Date(start).getDate()).toBe(22);
    expect(new Date(end).getDate()).toBe(23);
    expect([openFor(5), openFor(140), openFor(null)]).toEqual(['5h', '5 days', '']);
  });
});
