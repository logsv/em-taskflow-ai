import React from 'react';
import { render, screen } from '@testing-library/react';
import { ExecutiveSummary } from './ExecutiveSummary';

describe('ExecutiveSummary health card', () => {
  it('says "Not enough data" when the audit stored no score', () => {
    render(<ExecutiveSummary summary={{ healthScore: null, metrics: {} }} actionItems={[]} />);
    expect(screen.getByText('Not enough data')).toBeInTheDocument();
    expect(screen.queryByText('/100')).toBeNull();
  });

  it('shows the score out of 100 when there is one', () => {
    render(<ExecutiveSummary summary={{ healthScore: 72, metrics: {} }} actionItems={[]} />);
    expect(screen.getByText('72')).toBeInTheDocument();
    expect(screen.getByText('/100')).toBeInTheDocument();
  });
});
