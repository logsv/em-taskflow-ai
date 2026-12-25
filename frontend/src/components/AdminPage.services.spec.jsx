import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { ServiceCatalog, SERVICE_CATALOG, storageCheckText } from './AdminPage';
import { SystemStatusDrawer } from './admin/drawers/SystemStatusDrawer';

const PROBED = SERVICE_CATALOG.filter((s) => s.checked).map((s) => s.key);
const NOT_PROBED = SERVICE_CATALOG.filter((s) => !s.checked).map((s) => s.key);

describe('ServiceCatalog', () => {
  it('shows no database password or username anywhere', () => {
    const { container } = render(<ServiceCatalog services={{}} />);
    expect(container.textContent).not.toMatch(/password/i);
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs.some((h) => /username=|password=/i.test(h))).toBe(false);
  });

  it('puts a status dot only on services the backend probes', () => {
    render(<ServiceCatalog services={{ langfuse: { status: 'configured' }, adminer: { status: 'offline' }, temporal: { status: 'online' }, promptfoo: { status: 'not_checked' } }} />);
    for (const key of PROBED) {
      expect(within(screen.getByTestId(`service-${key}`)).getByRole('img')).toBeInTheDocument();
    }
    for (const key of NOT_PROBED) {
      expect(within(screen.getByTestId(`service-${key}`)).queryByRole('img')).toBeNull();
    }
  });

  it('draws an offline probe as a grey "Offline" dot, not a green or missing one', () => {
    render(<ServiceCatalog services={{ adminer: { status: 'offline' } }} />);
    const dot = within(screen.getByTestId('service-adminer')).getByRole('img', { name: 'Offline' });
    expect(dot).toHaveClass('status-offline');
    expect(dot).not.toHaveClass('status-online');
  });

  it('counts online services from the probe results', () => {
    render(<ServiceCatalog services={{ langfuse: { status: 'configured' }, adminer: { status: 'offline' }, temporal: { status: 'online' } }} />);
    expect(screen.getByText('1 of 2 online')).toBeInTheDocument();
  });

  it('says whether Axiom log shipping is set up, without claiming it is online', () => {
    const { rerender } = render(<ServiceCatalog services={{ temporal: { status: 'online' }, axiom: { status: 'configured', dataset: 'my-logs' } }} />);
    const card = within(screen.getByTestId('service-axiom'));
    expect(card.getByText('Log shipping set up · dataset my-logs')).toBeInTheDocument();
    expect(card.queryByRole('img')).toBeNull();
    expect(screen.getByText('1 of 1 online')).toBeInTheDocument();

    rerender(<ServiceCatalog services={{ axiom: { status: 'not_configured', dataset: null } }} />);
    expect(card.getByText(/^Not set up/)).toBeInTheDocument();
    rerender(<ServiceCatalog services={undefined} />);
    expect(card.queryByText(/set up/)).toBeNull();
  });

  it('says whether Langfuse tracing is set up and links to the cloud', () => {
    const { rerender } = render(<ServiceCatalog services={{ langfuse: { status: 'configured' } }} />);
    const card = within(screen.getByTestId('service-langfuse'));
    expect(card.getByText('Tracing set up')).toBeInTheDocument();
    expect(card.getByRole('link')).toHaveAttribute('href', 'https://us.cloud.langfuse.com');
    rerender(<ServiceCatalog services={{ langfuse: { status: 'not_configured' } }} />);
    expect(card.getByText(/^Not set up/)).toBeInTheDocument();
  });

  it('claims nothing before the probes answer', () => {
    const { container } = render(<ServiceCatalog services={undefined} />);
    expect(container.querySelector('.status-dot')).toBeNull();
    expect(screen.queryByText(/online/)).toBeNull();
  });
});

describe('storageCheckText', () => {
  it('reports a real check, and "Not checked" when there is none', () => {
    expect(storageCheckText('up', 'PostgreSQL 16')).toBe('PostgreSQL 16 (Connected)');
    expect(storageCheckText('down', 'Vector store')).toBe('Vector store (Unavailable)');
    expect(storageCheckText(undefined, 'Vector store')).toBe('Vector store (Not checked)');
  });
});

describe('SystemStatusDrawer', () => {
  const open = (systemStatus) => render(<SystemStatusDrawer isOpen onClose={() => {}} systemStatus={systemStatus} documentsCount={3} />);

  it('does not call the databases up just because the API answered', () => {
    open({ status: 'online' });
    expect(screen.getByText('taskflow_backend (Not checked)')).toBeInTheDocument();
    expect(screen.getByText('taskflow_ai (Not checked)')).toBeInTheDocument();
    expect(screen.queryByText(/\(Up\)/)).toBeNull();
  });

  it('shows real check results when the backend sends them', () => {
    open({ status: 'online', health: { details: { database: 'up' } }, rag: { ready: true } });
    expect(screen.getByText('taskflow_backend (Up)')).toBeInTheDocument();
    expect(screen.getByText('taskflow_ai (3 docs)')).toBeInTheDocument();
  });

  it('shows a database that is down as unavailable', () => {
    open({ status: 'online', health: { details: { database: 'down' } } });
    expect(screen.getByText('taskflow_backend (Unavailable)')).toBeInTheDocument();
  });

  it('claims no agent activity and links Adminer without a username', () => {
    open({ status: 'online' });
    expect(screen.queryByText('10 / 10 Active')).toBeNull();
    expect(screen.getByText('10 agents')).toBeInTheDocument();
    const adminer = screen.getByText(/Adminer Postgres Explorer/).closest('a');
    expect(adminer.getAttribute('href')).toBe('http://127.0.0.1:8080/');
  });
});
