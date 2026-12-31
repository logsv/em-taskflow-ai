/**
 * RemoteMcpClient (GoF Adapter)
 * Calls tools on the official remote MCP servers (Atlassian, Notion) with the token from the
 * zero-setup OAuth connection (src/mcp/remoteMcpOAuth.js, ADR-013), and adapts the results to
 * the REST response shapes JiraClient / NotionClient already return, so the agent tools are
 * unchanged.
 *
 * Used only when an integration has no API token / integration secret / OAuth app token.
 * Without a connection every method throws, so callers report "unavailable", never empty data.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BaseIntegrationClient, PAGE_SIZE } from './BaseIntegrationClient.js';
import { getRemoteMcpAccess, REMOTE_MCP_SERVERS } from '../../mcp/remoteMcpOAuth.js';
import { readToolResult, saveToolResult } from '../../cache/toolResultCache.js';
import { recordHandledError, swallow } from '../../core/safe.js';

/** The most results notion-search returns. */
const NOTION_SEARCH_MAX = 50;

export class RemoteMcpNotConnectedError extends Error {
  constructor(name) {
    super(`${REMOTE_MCP_SERVERS[name]?.label || name} is not connected`);
    this.name = 'RemoteMcpNotConnectedError';
    this.code = 'REMOTE_MCP_NOT_CONNECTED';
  }
}

/** Text content of an MCP tool result, parsed as JSON when it is JSON. */
export function parseToolResult(result) {
  if (result?.isError) {
    const text = (result.content || []).map((c) => c?.text || '').join(' ').trim();
    throw new Error(`MCP tool error: ${text.slice(0, 200) || 'unknown'}`);
  }
  if (result?.structuredContent) return result.structuredContent;
  const text = (result?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class RemoteMcpClient extends BaseIntegrationClient {
  constructor() {
    super('remoteMcp', 15000);
    /** @type {Map<string, { client: Client, token: string }>} */
    this.sessions = new Map();
    this.cloudIds = new Map();
    this.connectFn = (name, url, token) => this.openSession(url, token);
  }

  async openSession(url, token) {
    const client = new Client({ name: 'em-taskflow-ai', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return client;
  }

  /** True when the zero-setup connection for `name` is usable. */
  async isConnected(name) {
    try {
      const access = await getRemoteMcpAccess(name);
      return access.status === 'connected';
    } catch (err) {
      recordHandledError(`integrations.clients.RemoteMcpClient.isConnected.${name}`, err);
      return false;
    }
  }

  async session(name) {
    const access = await getRemoteMcpAccess(name);
    if (access.status !== 'connected') throw new RemoteMcpNotConnectedError(name);
    const current = this.sessions.get(name);
    if (current && current.token === access.accessToken) return current.client;
    if (current) await this.closeSession(name);
    const client = await this.connectFn(name, REMOTE_MCP_SERVERS[name].serverUrl(), access.accessToken);
    this.sessions.set(name, { client, token: access.accessToken });
    return client;
  }

  async closeSession(name) {
    const current = this.sessions.get(name);
    this.sessions.delete(name);
    this.cloudIds.delete(name);
    if (current) await current.client.close().catch((e) => recordHandledError('integrations.clients.RemoteMcpClient.close', e));
  }

  /** Call one tool; a failed call drops the session so the next call reconnects. */
  async callTool(name, tool, args = {}) {
    return this.execute(`${name}.${tool}`, async () => {
      const client = await this.session(name);
      try {
        return parseToolResult(await client.callTool({ name: tool, arguments: args }));
      } catch (err) {
        await this.closeSession(name);
        throw err;
      }
    }, { tool });
  }

  // ---- Jira (Atlassian Rovo MCP server) ----

  async jiraCloudId(preferredSiteUrl = '') {
    if (this.cloudIds.has('jira')) return this.cloudIds.get('jira');
    const sites = await this.callTool('jira', 'getAccessibleAtlassianResources');
    const list = Array.isArray(sites) ? sites : (sites?.resources || []);
    const normalize = (u) => String(u || '').replace(/\/$/, '').toLowerCase();
    const site = list.find((s) => preferredSiteUrl && normalize(s.url) === normalize(preferredSiteUrl)) || list[0];
    if (!site?.id) throw new Error('Atlassian returned no Jira site for this account');
    this.cloudIds.set('jira', site.id);
    return site.id;
  }

  /**
   * @returns {Promise<{ issues: any[], total: number, isLast: boolean | null }>} the REST search
   * shape. `isLast` is null when Atlassian did not say whether there are more issues.
   */
  async jiraSearchJql(jql, { maxResults = 20, siteUrl = '', nextPageToken, fields = [] } = {}) {
    const cloudId = await this.jiraCloudId(siteUrl);
    const res = await this.callTool('jira', 'searchJiraIssuesUsingJql', {
      cloudId,
      jql,
      maxResults,
      fields: ['summary', 'status', 'assignee', 'priority', 'issuetype', 'created', 'updated', 'duedate', 'resolutiondate', 'issuelinks', ...fields],
      ...(nextPageToken ? { nextPageToken } : {}),
    });
    if (!Array.isArray(res?.issues)) throw new Error('Unexpected Jira MCP search response');
    const counted = Number.isFinite(res.total);
    return {
      ...res,
      total: counted ? res.total : res.issues.length,
      isLast: res.isLast ?? (counted ? res.total <= res.issues.length : null),
    };
  }

  async jiraGetIssue(issueKey, { siteUrl = '' } = {}) {
    const cloudId = await this.jiraCloudId(siteUrl);
    const res = await this.callTool('jira', 'getJiraIssue', { cloudId, issueIdOrKey: issueKey });
    if (!res?.key) throw new Error('Unexpected Jira MCP issue response');
    return res;
  }

  // ---- Notion (Notion MCP server) ----

  /** @returns {Promise<{ results: any[] }>} the REST search shape the notion tools read */
  async notionSearch(query, { pageSize = 10 } = {}) {
    const res = await this.callTool('notion', 'notion-search', { query: query || '', query_type: 'internal', page_size: Math.min(pageSize, NOTION_SEARCH_MAX) });
    const items = Array.isArray(res?.results) ? res.results : null;
    if (!items) throw new Error('Unexpected Notion MCP search response');
    return {
      results: items.slice(0, pageSize).map((r) => ({
        id: r.id,
        object: r.type || r.object || 'page',
        title: [{ plain_text: r.title || 'Untitled Page' }],
        url: r.url,
        last_edited_time: r.timestamp || r.last_edited_time || null,
      })),
    };
  }

  /**
   * The rows of a database's first view, so rows that view filters out are not included. SQL
   * would skip the filters, but Notion gives a workspace only a small shared allowance of it.
   * `properties` maps names to types ({ Status: 'status' }); a view over several databases has no types.
   * Notion limits these queries, so a Redis copy (at most 5 minutes old, ADR-010) is used first;
   * `cachedAt` says when it was read.
   */
  async notionDatabaseRows(databaseId) {
    const args = { databaseId: String(databaseId).replace(/-/g, '') };
    const copy = await readToolResult('notion_database_rows', 'remote_mcp', args);
    if (copy) return { ...copy.data, cachedAt: copy.cachedAt };
    const data = await this.readNotionDatabase(databaseId);
    // A read that broke off is not kept: the next one may get all rows.
    if (data.partialReason !== 'page_failed') await saveToolResult('notion_database_rows', 'remote_mcp', args, data);
    return data;
  }

  async readNotionDatabase(databaseId) {
    const db = await this.callTool('notion', 'notion-fetch', { id: databaseId });
    const text = String(db?.text || '');
    const view = text.match(/<view url="([^"]+)">\s*(\{[\s\S]*?\})\s*<\/view>/);
    if (!view) throw new Error('The Notion database has no view to read');
    const source = text.match(/<data-source-state>\s*(\{[\s\S]*?\})\s*<\/data-source-state>/)?.[1];
    const properties = source
      ? Object.entries(JSON.parse(source).schema || {}).map(([name, p]) => [name, p.type])
      : (JSON.parse(view[2]).displayProperties || []).map((name) => [name, null]);
    const read = await this.readAllPages('notionDatabaseRows', async ({ cursor }) => {
      const res = await this.callTool('notion', 'notion-query-data-sources', { data: { mode: 'view', view_url: view[1], page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) } });
      if (!Array.isArray(res?.results)) throw new Error('Unexpected Notion MCP query response');
      return { rows: res.results, more: Boolean(res.has_more), next: res.next_cursor };
    });
    return { title: String(db.title || '').trim(), properties: Object.fromEntries(properties), ...read, rows: await this.withUserNames(read.rows) };
  }

  /** Notion returns people as `user://<id>`: puts their names, or leaves the ID when it cannot be looked up. */
  async withUserNames(rows) {
    if (!JSON.stringify(rows).includes('user://')) return rows;
    const { rows: users } = await this.readAllPages('notionUsers', async ({ cursor }) => {
      const res = await this.callTool('notion', 'notion-get-users', cursor ? { start_cursor: cursor } : {});
      return { rows: res?.results || [], more: Boolean(res?.has_more), next: res?.next_cursor };
    }).catch(swallow('integrations.clients.RemoteMcpClient.notionUsers', { rows: [] }));
    const names = new Map(users.map((u) => [u.id, u.name]));
    const named = (value) => {
      const ids = [...String(typeof value === 'string' ? value : JSON.stringify(value) ?? '').matchAll(/user:\/\/([0-9a-f-]{36})/gi)].map(([, id]) => id);
      return ids.length > 0 && ids.every((id) => names.has(id)) ? ids.map((id) => names.get(id)).join(', ') : value;
    };
    return rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, named(value)])));
  }

  /**
   * A page's own dates and what is directly under it. Links to other pages are not children.
   * @returns {Promise<{ url: string|null, title: string, editedAt: string|null, children: Array<{ type: 'page'|'database', id: string, title: string }> }>}
   */
  async notionPageOutline(pageId) {
    const res = await this.callTool('notion', 'notion-fetch', { id: pageId });
    const content = String(res?.text || '').match(/<content>([\s\S]*)<\/content>/)?.[1];
    if (content === undefined && !/<blank-page>|<page /.test(String(res?.text || ''))) throw new Error('Unexpected Notion MCP page response');
    const children = [...(content || '').matchAll(/<(page|database)\b[^>]*\burl="[^"]*?([0-9a-f]{32})[^"]*"[^>]*>([\s\S]*?)<\/\1>/g)]
      .map(([, type, id, title]) => ({ type, id, title: title.replace(/<[^>]*>/g, '').trim() || 'Untitled' }));
    return { url: res.url || null, title: String(res.title || '').trim() || 'Untitled', editedAt: res.page_last_edited_at || null, children };
  }

  /** @returns {Promise<{ id, url, title, blocks_count, blocks }>} the shape NotionClient.getPageContent returns */
  async notionGetPage(pageId) {
    const res = await this.callTool('notion', 'notion-fetch', { id: pageId });
    const text = typeof res === 'string' ? res : (res?.text || res?.content || '');
    const title = (typeof res === 'object' && res?.title) || text.match(/^#\s+(.+)$/m)?.[1] || 'Untitled Notion Page';
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) throw new Error('Notion MCP returned no page content');
    const blocks = lines.map((line) => ({ type: 'paragraph', paragraph: { rich_text: [{ plain_text: line }] } }));
    return { id: pageId, url: (typeof res === 'object' && res?.url) || null, title, blocks_count: blocks.length, blocks };
  }
}

export const remoteMcpClient = new RemoteMcpClient();
export default remoteMcpClient;
