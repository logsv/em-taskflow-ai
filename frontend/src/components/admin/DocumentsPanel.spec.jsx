import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import DocumentsPanel from './DocumentsPanel';
import { AdminShell } from './AdminShell';
import { SERVICE_CATALOG, tabFromUrl } from '../AdminPage';

afterEach(() => vi.restoreAllMocks());

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
const show = (props = {}) => {
  const handlers = { onRefresh: vi.fn(), onView: vi.fn(), onDelete: vi.fn() };
  render(<DocumentsPanel documents={[]} loading={false} error="" pollMs={1} {...handlers} {...props} />);
  return handlers;
};
const choose = (name = 'policy.pdf') => fireEvent.change(screen.getByLabelText('Choose a document'), { target: { files: [new File(['x'], name)] } });

describe('Documents panel', () => {
  it('says a background upload was added only when it completed', async () => {
    const states = ['RUNNING', 'UNKNOWN', 'COMPLETED']; // UNKNOWN: one status check failed
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => (String(url).includes('/workflows/')
      ? reply(200, { status: states.shift() })
      : reply(202, { workflowId: 'wf1' })));
    const { onRefresh } = show();
    choose();
    expect(await screen.findByText('"policy.pdf" was added. You can ask about it in chat.')).toBeInTheDocument();
    expect(states).toEqual([]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows why an upload failed, directly or in the background', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(500, { error: 'The document was not added', details: 'No text content found in PDF' }));
    show();
    choose();
    expect(await screen.findByRole('alert')).toHaveTextContent('"policy.pdf" was not added: No text content found in PDF');
    fetch.mockImplementation(async (url) => (String(url).includes('/workflows/') ? reply(200, { status: 'FAILED', error: 'store down' }) : reply(202, { workflowId: 'wf1' })));
    choose('b.md');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('"b.md" was not added: store down'));
  });

  it('adds the sample handbook through the normal upload', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reply(200, { status: 'success' }));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Add the sample handbook' }));
    await screen.findByText(/sample-engineering-handbook.md" was added/);
    expect(await fetch.mock.calls[0][1].body.get('file').text()).toContain('acknowledges a page within 15 minutes');
  });

  it('does not say "No documents yet" when the list could not be read', () => {
    show({ error: 'store down' });
    expect(screen.getByRole('alert')).toHaveTextContent('store down');
    expect(screen.queryByText('No documents yet')).toBeNull();
  });
});

describe('Admin navigation', () => {
  it('puts everyday settings first and marks the open page', () => {
    render(<AdminShell activeTab="storage" onTabChange={() => {}} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.lastChild.textContent)).toEqual(['Connections', 'People', 'Documents', 'Overview', 'Operations']);
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Documents');
  });

  it('opens old links to the models and tools tabs on Connections', () => {
    expect(['?tab=tools', '?tab=models', ''].map(tabFromUrl)).toEqual(['settings', 'settings', 'settings']);
    expect(tabFromUrl('?tab=storage')).toBe('storage');
  });

  it('links only to local services, except the Axiom log collector and Langfuse Cloud', () => {
    const cloud = { axiom: 'app.axiom.co', langfuse: 'us.cloud.langfuse.com' };
    for (const { key, url } of SERVICE_CATALOG) {
      expect(new URL(url).hostname).toBe(cloud[key] ?? '127.0.0.1');
    }
  });
});
