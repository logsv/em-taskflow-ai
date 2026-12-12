import React from 'react';
import { render, screen, within, fireEvent } from '@testing-library/react';
import { ServiceCatalog, SERVICE_CATALOG, storageCheckText, IntegrationsPanel } from './AdminPage';
import { healthPill } from './admin/AdminShell';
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
    render(<ServiceCatalog services={{ langfuse: { status: 'online' }, adminer: { status: 'offline' }, temporal: { status: 'online' }, promptfoo: { status: 'not_checked' } }} />);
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
    render(<ServiceCatalog services={{ langfuse: { status: 'online' }, adminer: { status: 'offline' }, temporal: { status: 'online' } }} />);
    expect(screen.getByText('2 of 3 online')).toBeInTheDocument();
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
    expect(storageCheckText('down', 'Langfuse DB')).toBe('Langfuse DB (Unavailable)');
    expect(storageCheckText(undefined, 'Langfuse DB')).toBe('Langfuse DB (Not checked)');
  });
});

describe('SystemStatusDrawer', () => {
  const open = (systemStatus) => render(<SystemStatusDrawer isOpen onClose={() => {}} systemStatus={systemStatus} documentsCount={3} />);

  it('does not call the databases up just because the API answered', () => {
    open({ status: 'online' });
    expect(screen.getByText('taskflow_backend (Not checked)')).toBeInTheDocument();
    expect(screen.getByText('langfuse_db (Not checked)')).toBeInTheDocument();
    expect(screen.getByText('taskflow_ai (Not checked)')).toBeInTheDocument();
    expect(screen.queryByText(/\(Up\)/)).toBeNull();
  });

  it('shows real check results when the backend sends them', () => {
    open({ status: 'online', health: { details: { database: 'up', analyticsDb: 'down' } }, rag: { ready: true } });
    expect(screen.getByText('taskflow_backend (Up)')).toBeInTheDocument();
    expect(screen.getByText('langfuse_db (Unavailable)')).toBeInTheDocument();
    expect(screen.getByText('taskflow_ai (3 docs)')).toBeInTheDocument();
  });

  it('claims no agent activity and links Adminer without a username', () => {
    open({ status: 'online' });
    expect(screen.queryByText('10 / 10 Active')).toBeNull();
    expect(screen.getByText('10 agents')).toBeInTheDocument();
    const adminer = screen.getByText(/Adminer Postgres Explorer/).closest('a');
    expect(adminer.getAttribute('href')).toBe('http://127.0.0.1:8080/');
  });
});

describe('IntegrationsPanel', () => {
  it('shows each tool as tested, untested or not responding, from connection tests only', () => {
    render(<IntegrationsPanel connTestStatus={{
      jira: { success: true, message: 'ok' },
      github: { success: false, message: '401 Bad credentials' },
      notion: { loading: true },
    }} />);
    expect(within(screen.getByTestId('integration-jira')).getByText('Connected')).toBeInTheDocument();
    expect(within(screen.getByTestId('integration-github')).getByText('Not responding')).toBeInTheDocument();
    expect(within(screen.getByTestId('integration-github')).getByText('401 Bad credentials')).toBeInTheDocument();
    expect(within(screen.getByTestId('integration-notion')).getByText('Testing…')).toBeInTheDocument();
    expect(within(screen.getByTestId('integration-slack')).getByText('Not tested')).toBeInTheDocument();
  });

  it('tests one tool and opens setup from its row', () => {
    const onTest = vi.fn();
    const onSetUp = vi.fn();
    render(<IntegrationsPanel connTestStatus={{}} onTest={onTest} onSetUp={onSetUp} />);
    const row = screen.getByTestId('integration-googleCalendar');
    fireEvent.click(within(row).getByRole('button', { name: 'Test' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Set up' }));
    expect(onTest).toHaveBeenCalledWith('googleCalendar');
    expect(onSetUp).toHaveBeenCalledWith('googleCalendar');
  });
});

describe('healthPill', () => {
  it('counts probed services and never claims agent activity', () => {
    expect(healthPill(null).label).toBe('Checking…');
    expect(healthPill({ status: 'offline' })).toEqual({ ok: false, label: 'API not responding' });
    expect(healthPill({ status: 'online', services: { promptfoo: { status: 'not_checked' } } })).toEqual({ ok: true, label: 'API online' });
    expect(healthPill({ status: 'online', services: { langfuse: { status: 'online' }, adminer: { status: 'offline' }, temporal: { status: 'online' } } }))
      .toEqual({ ok: false, label: '2 of 3 services up' });
  });
});
