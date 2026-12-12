import React from 'react';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { apiFetch } from '../../services/apiClient.js';
import MemoryPanel, { subjectLabel, stateLabel } from './MemoryPanel.jsx';

vi.mock('../../services/apiClient.js', () => ({ apiFetch: vi.fn() }));

const reply = (body, status = 200) => Promise.resolve({ ok: status < 400, status, json: async () => body });
const page = (memories, extra = {}) => ({
  memories,
  total: memories.length,
  stats: { active: 2, inactive: 1, needsEmbedding: 1, embeddingModel: 'nomic-embed-text' },
  retention: { retentionDays: 365, historyDays: 30 },
  ...extra,
});
const alex = { id: 5, kind: 'fact', subjectType: 'engineer', subjectId: 'mem_alex', content: 'Alex leads payments', createdAt: '2026-12-01T10:00:00Z', invalidatedAt: null, supersededBy: null, embeddingModel: 'nomic-embed-text' };
const general = { id: 6, kind: 'preference', subjectType: 'general', subjectId: null, content: 'Keep notes short', createdAt: '2026-12-02T10:00:00Z', invalidatedAt: null, supersededBy: null, embeddingModel: null };

describe('MemoryPanel', () => {
  beforeEach(() => {
    apiFetch.mockReset();
  });

  it('lists the memories the API returns with their counts and retention', async () => {
    apiFetch.mockImplementation(() => reply(page([alex, general])));
    render(<MemoryPanel />);

    expect(await screen.findByText('Alex leads payments')).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/admin/memories?status=active&limit=50&offset=0');
    expect(within(screen.getByTestId('memory-5')).getByText('engineer · mem_alex')).toBeInTheDocument();
    expect(within(screen.getByTestId('memory-6')).getByText(/keywords only/)).toBeInTheDocument();
    expect(screen.getByText('1 need embedding (nomic-embed-text)')).toBeInTheDocument();
    expect(screen.getByText(/Kept 365 days; old versions kept 30 days/)).toBeInTheDocument();
  });

  it('sends filters to the API', async () => {
    apiFetch.mockImplementation(() => reply(page([])));
    render(<MemoryPanel />);
    await screen.findByText(/No memories match/);

    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'team' } });
    await waitFor(() => expect(apiFetch).toHaveBeenLastCalledWith('/admin/memories?status=active&limit=50&offset=0&subjectType=team'));
  });

  it('saves an edit with PATCH and reloads', async () => {
    apiFetch.mockImplementation((url, opts) => (opts?.method === 'PATCH' ? reply({ memory: alex, embedded: true }) : reply(page([alex]))));
    render(<MemoryPanel />);
    fireEvent.click(within(await screen.findByTestId('memory-5')).getByText('Edit'));
    fireEvent.change(screen.getByLabelText('Memory text'), { target: { value: 'Alex leads auth' } });
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'decision' } });
    fireEvent.click(screen.getByText('Save'));

    expect(await screen.findByText('Memory updated.')).toBeInTheDocument();
    const patch = apiFetch.mock.calls.find(([, o]) => o?.method === 'PATCH');
    expect(patch[0]).toBe('/admin/memories/5');
    expect(JSON.parse(patch[1].body)).toEqual({ content: 'Alex leads auth', kind: 'decision' });
  });

  it('deletes only after confirmation', async () => {
    apiFetch.mockImplementation((url, opts) => (opts?.method === 'DELETE' ? reply({ deletedIds: [5, 3] }) : reply(page([alex]))));
    const original = window.confirm;
    window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<MemoryPanel />);
    const del = within(await screen.findByTestId('memory-5')).getByText('Delete');

    fireEvent.click(del);
    expect(apiFetch.mock.calls.some(([, o]) => o?.method === 'DELETE')).toBe(false);
    fireEvent.click(del);
    expect(await screen.findByText('Deleted 2 rows.')).toBeInTheDocument();
    window.confirm = original;
  });

  it('reports a re-embedding failure from maintenance', async () => {
    apiFetch.mockImplementation((url, opts) => (opts?.method === 'POST'
      ? reply({ purged: { expired: 1, history: 0 }, embedding: { error: 'ECONNREFUSED' } })
      : reply(page([alex]))));
    render(<MemoryPanel />);
    await screen.findByText('Alex leads payments');
    fireEvent.click(screen.getByText(/Run retention/));
    expect(await screen.findByText(/Retention deleted 1 expired and 0 old versions\. Re-embedding failed: ECONNREFUSED/)).toBeInTheDocument();
  });

  it('shows the API error instead of an empty list', async () => {
    apiFetch.mockImplementation(() => reply({ error: 'A required service is unavailable.' }, 503));
    render(<MemoryPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load memories: A required service is unavailable.');
    expect(screen.queryByText(/No memories match/)).toBeNull();
  });

  it('labels subjects and states', () => {
    expect(subjectLabel(general)).toBe('General');
    expect(stateLabel(alex)).toBe('Active');
    expect(stateLabel({ invalidatedAt: '2026-12-03T00:00:00Z', supersededBy: 9 })).toBe('Superseded by #9 (2026-12-03)');
    expect(stateLabel({ invalidatedAt: '2026-12-03T00:00:00Z', supersededBy: null })).toBe('Retracted (2026-12-03)');
  });
});
