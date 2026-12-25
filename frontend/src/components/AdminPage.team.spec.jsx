import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import AdminPage, { formLevel, levelText } from './AdminPage';

const SAM = { id: 'mem_sam', displayName: 'Sam Okafor', email: 'sam@corp.io', aliases: [], currentLevel: null, targetLevel: null, tenureMonths: null, track: 'INDIVIDUAL_CONTRIBUTOR' };
const LEE = { ...SAM, id: 'mem_lee', displayName: 'Lee Kim', email: 'lee@corp.io', currentLevel: 'M1_EM', targetLevel: 'M2_DIR', tenureMonths: 30 };
let saved;

beforeEach(() => {
  saved = [];
  window.history.pushState({}, '', '/admin?tab=team');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init = {}) => {
    if (init.method === 'PUT') saved.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => (String(url).endsWith('/admin/team') ? { members: [SAM, LEE] } : {}) };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.pushState({}, '', '/');
});

const edit = async (name) => {
  render(<AdminPage onBackToChat={() => {}} />);
  const card = (await screen.findByRole('heading', { name })).closest('.team-card');
  fireEvent.click(card.querySelector('.btn-edit'));
  return { current: screen.getByLabelText('Current Seniority Level'), target: screen.getByLabelText('Target / Promotion Goal') };
};
const save = async (field) => {
  fireEvent.submit(field.closest('form'));
  await waitFor(() => expect(saved).toHaveLength(1));
  return saved[0];
};

describe('People levels', () => {
  it('says "Not set" instead of an assumed level', () => {
    expect(levelText(null)).toBe('Not set');
    expect(levelText('L5_SENIOR')).toBe('L5 SENIOR');
    expect(formLevel('M2_DIR')).toBe('M2_SENIOR_EM');
  });

  it('saves an unrelated edit without inventing a level or tenure', async () => {
    const { current, target } = await edit('Sam Okafor');
    expect(screen.queryByText('L4 MID')).toBeNull();
    expect([current.value, target.value]).toEqual(['', '']);
    expect(await save(current)).toMatchObject({ currentLevel: null, targetLevel: null, tenureMonths: null });
  });

  it('keeps saved values in an unrelated edit', async () => {
    const { current, target } = await edit('Lee Kim');
    expect([current.value, target.value]).toEqual(['M1_EM', 'M2_SENIOR_EM']);
    expect(await save(current)).toMatchObject({ currentLevel: 'M1_EM', tenureMonths: 30 });
  });

  it('clears a saved level with "Not set"', async () => {
    const { current } = await edit('Lee Kim');
    fireEvent.change(current, { target: { value: '' } });
    expect(await save(current)).toMatchObject({ currentLevel: null, targetLevel: 'M2_SENIOR_EM' });
  });

  it('keeps the form open and says why when saving fails', async () => {
    const { current } = await edit('Lee Kim');
    globalThis.fetch.mockImplementation(async () => ({ ok: false, status: 429, json: async () => ({ error: 'Too many requests' }) }));
    fireEvent.submit(current.closest('form'));
    expect((await screen.findByRole('alert')).textContent).toBe('Not saved: Too many requests');
    expect(current.isConnected).toBe(true);
  });
});
