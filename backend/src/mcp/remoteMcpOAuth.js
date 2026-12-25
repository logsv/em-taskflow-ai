/**
 * Zero-setup OAuth for the official remote MCP servers that support dynamic client registration
 * (RFC 7591): Atlassian (Jira) and Notion. See ADR-013.
 *
 * Connect needs no client ID: on first use the app discovers the server's authorization server
 * (RFC 9728 / RFC 8414), registers itself as a public client, and runs authorization code + PKCE
 * (S256) with a single-use `state`. Tokens are refreshed under the provider's row lock
 * (oauthShared.resolveOAuthTokens) and revoked at the provider on disconnect (RFC 7009).
 *
 * Storage (integration_credentials, encrypted by oauthStore):
 * - `<name>_mcp`         the token set for the remote MCP server
 * - `<name>_mcp_client`  the registered client (client_id in `account`, auth_type 'oauth_client')
 * Pending authorization requests use oauth_pending_states under `<name>_mcp`.
 *
 * These tokens are only valid for the MCP server, never for the provider's REST API.
 * Tokens are never logged.
 */
import crypto from 'crypto';
import {
  discoverOAuthServerInfo,
  registerClient,
  startAuthorization,
  exchangeAuthorization,
  refreshAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import db from '../db/index.js';
import settingsService from '../services/settingsService.js';
import oauthStore from './oauthStore.js';
import { encryptSecret, decryptSecret } from './oauthCrypto.js';
import {
  consumeOAuthState,
  exchangeForPending,
  getPendingOAuthState,
  getOAuthConnectionDetails,
  normalizeReturnTo,
  resolveOAuthTokens,
  withExpiry,
  describeOAuthError,
} from './oauthShared.js';
import { recordHandledError } from '../core/safe.js';
import { info, warn } from '../utils/logger.js';

const CLIENT_NAME = 'EM TaskFlow AI';

/**
 * Official remote MCP servers with dynamic client registration.
 * `scope` asks only for what the read tools need.
 */
export const REMOTE_MCP_SERVERS = {
  jira: {
    label: 'Jira',
    serverUrl: () => settingsService.getCachedSettings()?.mcp?.jira?.mcpUrl || 'https://mcp.atlassian.com/v1/mcp/authv2',
    scope: 'read:me read:jira-work offline_access',
  },
  notion: {
    label: 'Notion',
    serverUrl: () => settingsService.getCachedSettings()?.mcp?.notion?.mcpUrl || 'https://mcp.notion.com/mcp',
    scope: undefined,
  },
};

const tokenKey = (name) => `${name}_mcp`;
const clientKey = (name) => `${name}_mcp_client`;

let fetchImpl = (...args) => fetch(...args);
const serverInfoCache = new Map();
const SERVER_INFO_TTL_MS = 60 * 60 * 1000;

function spec(name) {
  const s = REMOTE_MCP_SERVERS[name];
  if (!s) throw new Error(`No remote MCP server for ${name}`);
  return s;
}

/** Authorization server details for a remote MCP server, cached for an hour. */
async function serverInfo(name) {
  const serverUrl = spec(name).serverUrl();
  const cached = serverInfoCache.get(serverUrl);
  if (cached && Date.now() - cached.at < SERVER_INFO_TTL_MS) return cached.value;
  const found = await discoverOAuthServerInfo(serverUrl, { fetchFn: fetchImpl });
  if (!found?.authorizationServerMetadata?.registration_endpoint) {
    throw new Error(`${spec(name).label} MCP server does not support dynamic client registration`);
  }
  const value = {
    serverUrl,
    authorizationServerUrl: found.authorizationServerUrl,
    metadata: found.authorizationServerMetadata,
    resource: found.resourceMetadata?.resource ? new URL(found.resourceMetadata.resource) : undefined,
  };
  serverInfoCache.set(serverUrl, { at: Date.now(), value });
  return value;
}

/** The stored client registration, or null when there is none for this issuer and redirect URL. */
async function storedClient(name, issuer, redirectUrl) {
  const row = await db.getIntegrationCredential(clientKey(name));
  const account = row?.account || {};
  if (!account.client_id || account.issuer !== issuer || account.redirect_uri !== redirectUrl) return null;
  const secret = row.access_token_enc ? decryptSecret(row.access_token_enc) : null;
  return {
    client_id: account.client_id,
    ...(secret ? { client_secret: secret } : {}),
    redirect_uris: [redirectUrl],
    token_endpoint_auth_method: account.token_endpoint_auth_method || 'none',
  };
}

/** Register this app with the provider's authorization server, once per issuer and redirect URL. */
async function ensureClient(name, si, redirectUrl) {
  const existing = await storedClient(name, si.metadata.issuer, redirectUrl);
  if (existing) return existing;
  const registered = await registerClient(si.authorizationServerUrl, {
    metadata: si.metadata,
    clientMetadata: {
      client_name: CLIENT_NAME,
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(spec(name).scope ? { scope: spec(name).scope } : {}),
    },
    fetchFn: fetchImpl,
  });
  await db.saveIntegrationCredential(clientKey(name), {
    authType: 'oauth_client',
    accessTokenEnc: encryptSecret(registered.client_secret),
    account: {
      client_id: registered.client_id,
      issuer: si.metadata.issuer,
      redirect_uri: redirectUrl,
      token_endpoint_auth_method: registered.token_endpoint_auth_method || 'none',
      registered_at: new Date().toISOString(),
    },
    status: 'registered',
  });
  info({ module: 'remoteMcpOAuth', action: 'registerClient', provider: name }, `Registered OAuth client with the ${spec(name).label} MCP server`);
  return { ...registered, redirect_uris: [redirectUrl] };
}

/**
 * Start a connection: returns the provider sign-in URL.
 * @param {string} name jira | notion
 * @param {{ redirectUrl: string, returnTo?: 'admin'|'chat' }} opts
 */
export async function startRemoteMcpOAuth(name, { redirectUrl, returnTo = 'admin' }) {
  const si = await serverInfo(name);
  const clientInformation = await ensureClient(name, si, redirectUrl);
  const state = crypto.randomBytes(16).toString('hex');
  const { authorizationUrl, codeVerifier } = await startAuthorization(si.authorizationServerUrl, {
    metadata: si.metadata,
    clientInformation,
    redirectUrl,
    scope: spec(name).scope,
    state,
    resource: si.resource,
  });
  const url = authorizationUrl.toString();
  await oauthStore.setPending(tokenKey(name), { state, url, codeVerifier, returnTo: normalizeReturnTo(returnTo) });
  return url;
}

/** True when the pending authorization request for `name` was started by the remote MCP flow. */
export async function hasRemoteMcpPending(name) {
  return !!(await oauthStore.getPending(tokenKey(name)));
}

/** Complete a connection from the callback. Throws OAuthStateError on a bad or expired state. */
export async function completeRemoteMcpOAuth(name, code, state, { redirectUrl }) {
  const pending = await consumeOAuthState(tokenKey(name), state);
  return exchangeForPending(pending, async () => {
    const si = await serverInfo(name);
    const clientInformation = await storedClient(name, si.metadata.issuer, redirectUrl);
    if (!clientInformation) throw new Error(`${spec(name).label} MCP client registration is missing. Start the connection again.`);
    const tokens = await exchangeAuthorization(si.authorizationServerUrl, {
      metadata: si.metadata,
      clientInformation,
      authorizationCode: code,
      codeVerifier: pending.codeVerifier,
      redirectUri: redirectUrl,
      resource: si.resource,
      fetchFn: fetchImpl,
    });
    await oauthStore.saveTokens(tokenKey(name), withExpiry(tokens), { resources: [] });
    return { status: 'authorized', returnTo: pending.returnTo, mode: 'remote_mcp' };
  });
}

/**
 * Usable tokens for the remote MCP server, refreshed when expired.
 * @returns {Promise<{ status: 'connected'|'expired'|'disconnected', accessToken: string|null }>}
 */
export async function getRemoteMcpAccess(name, { redirectUrl } = {}) {
  const refresher = {
    requestRefresh: async (refreshToken) => {
      const si = await serverInfo(name);
      const row = await db.getIntegrationCredential(clientKey(name));
      const account = row?.account || {};
      if (!account.client_id) throw new Error('client registration missing');
      const clientInformation = {
        client_id: account.client_id,
        ...(row.access_token_enc ? { client_secret: decryptSecret(row.access_token_enc) } : {}),
        redirect_uris: [redirectUrl || account.redirect_uri],
        token_endpoint_auth_method: account.token_endpoint_auth_method || 'none',
      };
      return refreshAuthorization(si.authorizationServerUrl, {
        metadata: si.metadata,
        clientInformation,
        refreshToken,
        resource: si.resource,
        fetchFn: fetchImpl,
      });
    },
  };
  const { status, tokens } = await resolveOAuthTokens(tokenKey(name), refresher);
  return { status, accessToken: status === 'connected' ? tokens.access_token : null };
}

/** RFC 7009 revocation; failures are logged, never thrown. */
async function revoke(name, tokens) {
  try {
    const si = await serverInfo(name);
    const endpoint = si.metadata.revocation_endpoint;
    const row = await db.getIntegrationCredential(clientKey(name));
    const clientId = row?.account?.client_id;
    if (!endpoint || !clientId) return false;
    for (const [token, hint] of [[tokens?.refresh_token, 'refresh_token'], [tokens?.access_token, 'access_token']]) {
      if (!token) continue;
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }).toString(),
      });
      if (!res.ok) warn({ module: 'remoteMcpOAuth', action: 'revoke', provider: name, statusCode: res.status }, `${spec(name).label} token revocation was not accepted`);
    }
    return true;
  } catch (err) {
    recordHandledError(`mcp.remoteMcpOAuth.revoke.${name}`, new Error(describeOAuthError(err)));
    return false;
  }
}

/** Revoke at the provider, then forget the tokens. The client registration is kept for reuse. */
export async function disconnectRemoteMcp(name) {
  const tokens = await oauthStore.getTokens(tokenKey(name));
  const revoked = tokens ? await revoke(name, tokens) : false;
  await oauthStore.clear(tokenKey(name));
  return { revoked };
}

/** Status for Admin and the connect card. */
export async function getRemoteMcpStatus(name) {
  const access = await getRemoteMcpAccess(name);
  const pending = await getPendingOAuthState(tokenKey(name));
  return {
    status: access.status,
    serverUrl: spec(name).serverUrl(),
    pendingAuthorizationUrl: pending?.url || null,
    connection: await getOAuthConnectionDetails(tokenKey(name)),
  };
}

/** Test hooks. */
export function setRemoteMcpFetchForTests(fn) {
  fetchImpl = fn || ((...args) => fetch(...args));
  serverInfoCache.clear();
}
