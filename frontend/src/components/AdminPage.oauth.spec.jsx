import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { OAuthConnectPanel, readOAuthResult } from './AdminPage';

describe('readOAuthResult', () => {
  it('returns null when no OAuth callback params are present', () => {
    expect(readOAuthResult('?tab=settings')).toBeNull();
  });

  it('reads a success outcome for the provider', () => {
    expect(readOAuthResult('?tab=settings&github_oauth=success')).toEqual({
      provider: 'github',
      success: true,
      message: 'GitHub connected via OAuth.',
    });
  });

  it('maps known failure reasons and ignores unknown ones', () => {
    expect(readOAuthResult('?notion_oauth=error&reason=invalid_state').message).toMatch(/Notion OAuth failed: the request expired/);
    expect(readOAuthResult('?jira_oauth=error&reason=<b>x</b>').message).toBe('Atlassian Jira OAuth failed: the connection could not be completed.');
  });
});

describe('OAuthConnectPanel', () => {
  const baseProps = {
    provider: 'github',
    title: 'GitHub OAuth App',
    oauthSettings: { clientId: 'gh-id', clientSecret: '' },
    onToggleSecret: () => {},
    setupHint: 'hint',
  };

  it('shows credentials and a Connect button when disconnected', () => {
    const onConnect = vi.fn();
    const onFieldChange = vi.fn();
    render(<OAuthConnectPanel {...baseProps} status={{ oauthStatus: 'disconnected' }} onConnect={onConnect} onFieldChange={onFieldChange} />);
    expect(screen.getByLabelText('GitHub OAuth Client ID')).toHaveValue('gh-id');
    fireEvent.change(screen.getByLabelText('GitHub OAuth Client Secret'), { target: { value: 's3cret' } });
    expect(onFieldChange).toHaveBeenCalledWith('clientSecret', 's3cret');
    fireEvent.click(screen.getByRole('button', { name: /Connect with GitHub/ }));
    expect(onConnect).toHaveBeenCalled();
  });

  it('shows the connected state with detail and a Disconnect button', () => {
    const onDisconnect = vi.fn();
    render(<OAuthConnectPanel {...baseProps} provider="notion" status={{ oauthStatus: 'connected' }} connectedDetail="Acme HQ" onDisconnect={onDisconnect} />);
    expect(screen.getByText(/Connected via Notion OAuth \(Acme HQ\)/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Notion OAuth Client ID')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect OAuth' }));
    expect(onDisconnect).toHaveBeenCalled();
  });

  it('says Jira needs no setup when Connect uses the official MCP server', () => {
    render(<OAuthConnectPanel {...baseProps} provider="jira" status={{ oauthStatus: 'disconnected', connectMode: 'remote_mcp' }} onConnect={() => {}} onFieldChange={() => {}} />);
    expect(screen.getByTestId('oauth-zero-setup-jira')).toHaveTextContent(/No setup needed/);
    expect(screen.getByRole('button', { name: /Connect with Atlassian Jira/ })).toBeEnabled();
  });

  it('shows a remote MCP connection as connected', () => {
    render(<OAuthConnectPanel {...baseProps} provider="notion" status={{ oauthStatus: 'disconnected', connectMode: 'remote_mcp', remoteMcp: { status: 'connected' } }} onDisconnect={() => {}} />);
    expect(screen.getByText(/Connected via the official Notion MCP server/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect OAuth' })).toBeInTheDocument();
    expect(screen.queryByTestId('oauth-zero-setup-notion')).toBeNull();
  });

  it('warns when the token expired', () => {
    render(<OAuthConnectPanel {...baseProps} provider="jira" status={{ oauthStatus: 'expired' }} onDisconnect={() => {}} />);
    expect(screen.getByText(/Atlassian Jira OAuth token expired/)).toBeInTheDocument();
  });

  it('disables Connect while connecting', () => {
    render(<OAuthConnectPanel {...baseProps} status={null} connecting onConnect={() => {}} onFieldChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'Connecting...' })).toBeDisabled();
  });
});
