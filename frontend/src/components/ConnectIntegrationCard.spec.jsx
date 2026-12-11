import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import ConnectIntegrationCard, { OAUTH_MESSAGE_TYPE, DISMISSED_KEY } from './ConnectIntegrationCard';
import { readOAuthDone } from './OAuthDone';

const GITHUB = { provider: 'github', label: 'GitHub', reason: 'disconnected', blocking: true, authorizationUrl: 'https://github.com/login/oauth/authorize?state=x' };
const NOTION_SETUP = { provider: 'notion', label: 'Notion', reason: 'not_configured', blocking: true, authorizationUrl: null };
const JIRA_TOKEN_STILL_WORKS = { provider: 'jira', label: 'Jira', reason: 'expired', blocking: false, authorizationUrl: 'https://jira.example/auth' };

const sendOAuthMessage = (data, origin = window.location.origin) =>
  act(() => { window.dispatchEvent(new MessageEvent('message', { data: { type: OAUTH_MESSAGE_TYPE, ...data }, origin })); });

describe('ConnectIntegrationCard', () => {
  let openSpy;
  let popup;

  beforeEach(() => {
    popup = { location: { href: '' }, close: vi.fn() };
    openSpy = vi.spyOn(window, 'open').mockReturnValue(popup);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('renders nothing without items', () => {
    const { container } = render(<ConnectIntegrationCard items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows one card naming every blocked tool: Connect where it can, "Ask your admin" where it is not set up', () => {
    render(<ConnectIntegrationCard items={[GITHUB, NOTION_SETUP]} question="q" />);
    expect(screen.getByText('This needs GitHub and Notion')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Connect GitHub/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Notion/ })).toBeNull();
    expect(screen.getByText(/Notion isn't set up yet\. Ask your admin\./)).toBeInTheDocument();
  });

  it('shows nothing for a tool whose stored token still works', () => {
    const { container } = render(<ConnectIntegrationCard items={[JIRA_TOKEN_STILL_WORKS]} question="q" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('offers Reconnect when a sign-in expired', () => {
    render(<ConnectIntegrationCard items={[{ ...GITHUB, reason: 'expired' }]} question="q" />);
    expect(screen.getByRole('button', { name: /Reconnect GitHub/ })).toBeInTheDocument();
  });

  it('hides the card on "Not now" and keeps it hidden for the rest of the tab session', () => {
    const { container, unmount } = render(<ConnectIntegrationCard items={[GITHUB]} question="q" />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(container).toBeEmptyDOMElement();
    expect(JSON.parse(window.sessionStorage.getItem(DISMISSED_KEY))).toEqual(['github']);
    unmount();

    const again = render(<ConnectIntegrationCard items={[GITHUB]} question="another question" />);
    expect(again.container).toBeEmptyDOMElement();
    again.unmount();

    render(<ConnectIntegrationCard items={[NOTION_SETUP]} question="q" />);
    expect(screen.getByText('This needs Notion')).toBeInTheDocument();
  });

  it('opens a popup on click and points it at a fresh chat-return authorization URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ status: 'redirect_required', authorizationUrl: 'https://github.com/fresh' }), { status: 200 }));
    render(<ConnectIntegrationCard items={[GITHUB]} question="q" />);
    fireEvent.click(screen.getByRole('button', { name: /Connect GitHub/ }));
    expect(openSpy).toHaveBeenCalled();
    await waitFor(() => expect(popup.location.href).toBe('https://github.com/fresh'));
    expect(fetchSpy.mock.calls[0][0]).toContain('/mcp/github/oauth/start?return_to=chat');
  });

  it('resends the question once after a successful connection, for the latest answer only', async () => {
    const onResend = vi.fn();
    const { rerender } = render(<ConnectIntegrationCard items={[GITHUB]} question="Show my PRs" canResend onResend={onResend} />);
    sendOAuthMessage({ provider: 'github', outcome: 'success' });
    sendOAuthMessage({ provider: 'github', outcome: 'success' });
    expect(onResend).toHaveBeenCalledTimes(1);
    expect(onResend).toHaveBeenCalledWith('Show my PRs');
    expect(screen.getByRole('status')).toHaveTextContent('✓ GitHub connected');
    expect(screen.queryByRole('button', { name: /Connect GitHub/ })).toBeNull();

    const older = vi.fn();
    rerender(<ConnectIntegrationCard key="old" items={[GITHUB]} question="old question" canResend={false} onResend={older} />);
    sendOAuthMessage({ provider: 'github', outcome: 'success' });
    expect(older).not.toHaveBeenCalled();
  });

  it('ignores messages from other origins and other providers, and reports a failed connection', () => {
    const onResend = vi.fn();
    render(<ConnectIntegrationCard items={[GITHUB]} question="q" canResend onResend={onResend} />);
    sendOAuthMessage({ provider: 'github', outcome: 'success' }, 'https://evil.example');
    sendOAuthMessage({ provider: 'jira', outcome: 'success' });
    expect(onResend).not.toHaveBeenCalled();
    sendOAuthMessage({ provider: 'github', outcome: 'error', reason: 'denied' });
    expect(screen.getByText(/didn't complete/)).toBeInTheDocument();
    expect(onResend).not.toHaveBeenCalled();
  });
});

describe('readOAuthDone', () => {
  it('reads the callback outcome for a known provider only', () => {
    expect(readOAuthDone('?provider=github&github_oauth=success')).toEqual({ provider: 'github', label: 'GitHub', outcome: 'success', reason: null });
    expect(readOAuthDone('?provider=notion&notion_oauth=error&reason=invalid_state')).toEqual(expect.objectContaining({ outcome: 'error', reason: 'invalid_state' }));
    expect(readOAuthDone('?provider=evil&evil_oauth=success')).toBeNull();
  });
});
