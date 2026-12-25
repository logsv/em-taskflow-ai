import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import Sidebar, { plainText, deriveShortHeader } from './Sidebar';

afterEach(() => vi.restoreAllMocks());

describe('sidebar thread text', () => {
  it('shows a markdown answer as plain words', () => {
    const md = '## **Sprint risk**\n\n| Ticket | Status |\n|---|---|\n| [ENG-12](https://x/ENG-12) | `Blocked` |\n\n- one\n> quote';
    const text = plainText(md);
    expect(text).not.toMatch(/[#*|`>[\]]|---|https?:/);
    expect(text).toContain('Sprint risk');
    expect(text).toContain('ENG-12');
    expect(text).toContain('Blocked');
  });

  it('titles a thread from its first real line, shortened', () => {
    expect(deriveShortHeader('\n\n### Why is the release late and who is blocked on review?')).toBe('Why is the release late and who is…');
    expect(deriveShortHeader('```js\nx\n```')).toBe('New chat');
    expect(deriveShortHeader(null)).toBe('New chat');
  });
});

describe('sidebar owner', () => {
  const renderWith = (owner) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).includes('/team/owner') ? { owner } : { summary: {} }) }));
    render(<Sidebar isOpen setIsOpen={() => {}} />);
  };

  it('shows the signed-in owner by name', async () => {
    renderWith({ id: 'mem_1', displayName: 'Priya Natarajan' });
    expect(await screen.findByText('Priya Natarajan')).toBeInTheDocument();
  });

  it('does not invent a role when the owner is unknown', async () => {
    renderWith(null);
    expect(await screen.findByText('Signed in')).toBeInTheDocument();
    expect(screen.queryByText('Engineering Manager')).toBeNull();
  });
});

describe('sidebar links', () => {
  it.each([
    ['Overview', '/'],
    ['My Day', '/today'],
    ['Action items', '/actions'],
    ['Settings and tools', '/admin'],
  ])('opens %s in a new tab', (name, path) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({}) });
    render(<Sidebar isOpen setIsOpen={() => {}} />);
    const link = screen.getByRole('link', { name: new RegExp(name) });
    expect(link).toHaveAttribute('href', path);
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('keeps Quick actions in the current chat', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({}) });
    const onOpenQuickActions = vi.fn();
    render(<Sidebar isOpen setIsOpen={() => {}} onOpenQuickActions={onOpenQuickActions} />);
    fireEvent.click(screen.getByRole('button', { name: /Quick actions/ }));
    expect(onOpenQuickActions).toHaveBeenCalledOnce();
  });
});
