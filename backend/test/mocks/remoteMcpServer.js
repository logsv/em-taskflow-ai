/**
 * Fake OAuth endpoints of a remote MCP server (RFC 9728 discovery, RFC 8414 metadata,
 * RFC 7591 registration, token, RFC 7009 revocation) for the zero-setup connection specs.
 * Specs never reach the real Atlassian or Notion servers.
 */
import { setRemoteMcpFetchForTests } from '../../src/mcp/remoteMcpOAuth.js';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * Installs the fake for every remote MCP server URL. Returns the recorded requests.
 * @param {{ tokenResponse?: object, registration?: boolean }} [opts]
 */
export function installFakeRemoteMcpServer({ tokenResponse = null, registration = true } = {}) {
  const calls = { register: [], token: [], revoke: [] };
  let registered = 0;
  const fake = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = typeof init.body === 'string' ? init.body : (init.body ? String(init.body) : '');
    const origin = url.origin;
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return json(200, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/as`] });
    }
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server') || url.pathname.startsWith('/as/.well-known') || url.pathname.startsWith('/.well-known/openid-configuration')) {
      return json(200, {
        issuer: `${origin}/as`,
        authorization_endpoint: `${origin}/as/authorize`,
        token_endpoint: `${origin}/as/token`,
        ...(registration ? { registration_endpoint: `${origin}/as/register` } : {}),
        revocation_endpoint: `${origin}/as/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/as/register') {
      registered += 1;
      const meta = JSON.parse(body);
      calls.register.push(meta);
      return json(201, { ...meta, client_id: `client-${registered}` });
    }
    if (url.pathname === '/as/token') {
      const params = Object.fromEntries(new URLSearchParams(body));
      calls.token.push(params);
      return json(200, tokenResponse || { access_token: `at-${params.grant_type}`, refresh_token: 'rt-new', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.pathname === '/as/revoke') {
      calls.revoke.push(Object.fromEntries(new URLSearchParams(body)));
      return new Response('', { status: 200 });
    }
    return json(404, { error: 'not_found' });
  };
  setRemoteMcpFetchForTests(fake);
  return calls;
}

export function uninstallFakeRemoteMcpServer() {
  setRemoteMcpFetchForTests(null);
}
