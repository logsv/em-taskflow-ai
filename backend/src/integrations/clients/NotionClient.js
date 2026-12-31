/**
 * NotionClient (GoF Adapter / Facade Pattern)
 * Encapsulates Notion REST API communication, authentication header normalization,
 * and structured logging.
 */

import { BaseIntegrationClient } from './BaseIntegrationClient.js';
import settingsService from '../../services/settingsService.js';
import { recordHandledError, swallow } from '../../core/safe.js';
import { getNotionOAuthAccess } from '../../mcp/notionOAuthProvider.js';
import { remoteMcpClient } from './RemoteMcpClient.js';

const MAX_BLOCK_PAGES = 20;
const MAX_TASK_DATABASES = 5;
/** How much of a section one check reads. Notion is read one page at a time. */
const MAX_SECTION_PAGES = 40;
const MAX_SECTION_DATABASES = 10;
const DONE_RE = /^(done|complete[d]?|closed|cancell?ed|resolved|archived|won'?t do)$/i;

/** The text of a REST property value. */
function plainValue(property) {
  const value = property?.[property?.type];
  // Text comes in pieces of one sentence; people and tags are separate names.
  if (Array.isArray(value)) return value.map((v) => v.plain_text ?? v.name ?? '').join(['title', 'rich_text'].includes(property.type) ? '' : ', ');
  return value && typeof value === 'object' ? value.name || value.start || null : value ?? null;
}

const USER_ID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
/** The names in a person property, or null. An ID that could not be turned into a name tells nobody who it is. */
const personNames = (value) => (value && !USER_ID.test(value) ? value : null);

/** Which columns hold a task's fields, and the rows that are not done. Null without a title and a status. */
function taskRows({ properties, rows }) {
  const named = (pattern) => Object.keys(properties || {}).find((name) => pattern.test(name));
  const title = Object.keys(properties || {}).find((name) => properties[name] === 'title') || named(/^(task name|tasks?|name|title)$/i);
  const status = named(/^status$/i) || Object.keys(properties || {}).find((name) => properties[name] === 'status');
  if (!title || !status) return null;
  const priority = named(/^priority$/i);
  const due = named(/^(due|due date|deadline)$/i);
  const assignee = named(/^(assignees?|assigned to|assign|owner|responsible)$/i) || Object.keys(properties || {}).find((name) => ['people', 'person'].includes(properties[name]));
  return {
    columns: { title, status, priority, due, assignee },
    open: rows.filter((row) => row[title] && !DONE_RE.test(String(row[status] || '').trim())),
    dueOf: (row) => row[due] || row[`date:${due}:start`] || null,
  };
}

/** The rows of one database that are not done, when it has a title and a status. */
function openTasks(db) {
  const { columns: { title, status, priority, assignee }, open, dueOf } = taskRows(db) || { columns: {}, open: [] };
  return open.map((row) => ({
    title: row[title], status: row[status] || null, priority: row[priority] || null,
    due: dueOf(row), assignee: personNames(row[assignee]), url: row.url, database: db.title,
  }));
}

/** An empty person column: nothing, or an empty list written as text. An ID that has no name is still an owner. */
const isEmpty = (value) => !value || (Array.isArray(value) && value.length === 0) || /^\s*(\[\s*\])?\s*$/.test(String(value));

/**
 * Open tasks of one database for a health check, or null when it has no status column.
 * `due` and `hasOwner` are undefined when the database has no such column: that is not "no due date".
 */
function sectionTasks(db) {
  const found = taskRows(db);
  return found && found.open.map((row) => ({
    title: row[found.columns.title], url: row.url, database: db.title, status: row[found.columns.status] || null,
    due: found.columns.due ? String(found.dueOf(row) || '').slice(0, 10) || null : undefined,
    hasOwner: found.columns.assignee ? !isEmpty(row[found.columns.assignee]) : undefined,
  }));
}

export class NotionClient extends BaseIntegrationClient {
  constructor() {
    super('notion', 5000);
  }

  /**
   * Resolves authentication headers and settings.
   * @param {Record<string, any>} overrides
   */
  getCredentials(overrides = {}) {
    const raw = settingsService.getCachedSettings() || settingsService.cachedRawSettings || {};
    const notion = raw?.mcp?.notion || {};

    const apiKey = (overrides.apiKey !== undefined ? overrides.apiKey : (overrides.token !== undefined ? overrides.token : (notion.apiKey || ''))).trim();
    const cleanToken = apiKey.replace(/^Bearer\s+/i, '');
    const authHeader = cleanToken ? `Bearer ${cleanToken}` : '';

    return { apiKey: cleanToken, authHeader };
  }

  /**
   * Credentials for data calls: a connected Notion OAuth token takes precedence over the
   * integration secret, unless the caller passes an explicit key.
   * @param {Record<string, any>} overrides
   */
  async resolveCredentials(overrides = {}) {
    const creds = this.getCredentials(overrides);
    if (overrides.apiKey !== undefined || overrides.token !== undefined) return creds;
    const access = await getNotionOAuthAccess().catch(swallow('integrations.clients.NotionClient.oauthToken', null));
    if (access?.status === 'connected') {
      return { apiKey: access.accessToken, authHeader: `Bearer ${access.accessToken}`, authMode: 'oauth' };
    }
    // OAuth was connected but can no longer be used: keep the integration secret and flag the reconnect.
    return access?.status === 'expired' ? { ...creds, oauthWarning: 'reconnect_required' } : creds;
  }

  /**
   * Tests connection to Notion API.
   * @param {Record<string, any>} credentials
   */
  async testConnection(credentials = {}) {
    const { apiKey, authHeader } = this.getCredentials(credentials);

    if (credentials.apiKey === '') {
      return this.formatTestResult(false, 'No Notion API Key configured');
    }

    if (!apiKey) {
      return this.formatTestResult(true, 'Notion connector initialized. Add Notion Integration Token to query roadmaps & OKRs.');
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    });

    try {
      return await this.execute('testConnection', async () => {
        // 1. Fetch current bot user
        const botRes = await http.get('https://api.notion.com/v1/users/me');
        const botName = botRes.data?.name || 'TaskFlow Integration Bot';

        // 2. Perform search to verify workspace scope
        const searchRes = await http.post('https://api.notion.com/v1/search', {
          page_size: 5,
        });

        const resultsCount = searchRes.data?.results?.length || 0;
        return this.formatTestResult(true, `Successfully connected to Notion workspace as '${botName}' (${resultsCount} accessible items)`, {
          botName,
          botId: botRes.data?.id,
          accessibleItems: resultsCount,
        });
      });
    } catch (err) {
      const msg = err.response?.data?.message || err.message;
      return this.formatTestResult(false, `Notion connection failed: ${msg}`, { error: msg });
    }
  }

  /** True when Notion can be read: an integration secret, an OAuth token or the Notion MCP connection. */
  async isReadable() {
    const { authHeader } = await this.resolveCredentials();
    return Boolean(authHeader) || remoteMcpClient.isConnected('notion');
  }

  /**
   * Searches workspace pages and databases.
   * @param {string} query
   * @param {Record<string, any>} options
   */
  async search(query, options = {}) {
    const { authHeader } = await this.resolveCredentials(options);
    if (!authHeader) {
      // No integration secret or OAuth app token: use the zero-setup Notion MCP connection (ADR-013).
      if (await remoteMcpClient.isConnected('notion')) return remoteMcpClient.notionSearch(query, { pageSize: options.pageSize || 10 });
      // An empty list would read as "nothing found".
      throw new Error('Notion is not connected');
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    });

    return this.execute('search', async () => {
      const body = {
        query: query || '',
        page_size: options.pageSize || 10,
      };
      if (options.filter) {
        body.filter = options.filter;
      }
      if (options.sort) body.sort = options.sort;
      const res = await http.post('https://api.notion.com/v1/search', body);
      return res.data;
    }, { query });
  }

  /**
   * Fetches page metadata and content blocks.
   * @param {string} pageId
   * @param {Record<string, any>} options
   */
  async getPageContent(pageId, options = {}) {
    const { authHeader } = await this.resolveCredentials(options);
    if (!pageId) return null;
    if (!authHeader) {
      if (await remoteMcpClient.isConnected('notion')) return remoteMcpClient.notionGetPage(pageId);
      return null;
    }

    const cleanPageId = pageId.replace(/-/g, '');
    const http = this.createAxiosInstance({
      Authorization: authHeader,
      'Notion-Version': '2022-06-28',
    });

    const blocksUrl = `https://api.notion.com/v1/blocks/${cleanPageId}/children`;
    const readAllBlocks = async () => {
      const results = [];
      let cursor = '';
      for (let page = 0; page < MAX_BLOCK_PAGES; page += 1) {
        const { data } = await http.get(`${blocksUrl}?page_size=100${cursor && `&start_cursor=${encodeURIComponent(cursor)}`}`);
        results.push(...(data?.results || []));
        if (!data?.has_more || !data.next_cursor) return { data: { results } };
        cursor = data.next_cursor;
      }
      throw new Error(`The Notion page has more than ${MAX_BLOCK_PAGES * 100} blocks`);
    };

    return this.execute('getPageContent', async () => {
      const [pageRes, blocksRes] = await Promise.all([
        http.get(`https://api.notion.com/v1/pages/${cleanPageId}`),
        options.allBlocks
          ? readAllBlocks()
          : http.get(`${blocksUrl}?page_size=50`).catch(swallow('integrations.notion', { data: { results: [] } })),
      ]);

      const titleProp = Object.values(pageRes.data?.properties || {}).find((p) => p.type === 'title');
      const title = titleProp?.title?.[0]?.plain_text || 'Untitled Notion Page';

      return {
        id: pageRes.data.id,
        url: pageRes.data.url,
        title,
        created_time: pageRes.data.created_time,
        last_edited_time: pageRes.data.last_edited_time,
        blocks_count: blocksRes.data?.results?.length || 0,
        blocks: blocksRes.data?.results || [],
      };
    }, { pageId: cleanPageId });
  }

  /**
   * Queries a Notion database.
   * @param {string} databaseId
   * @param {Record<string, any>} options
   */
  async queryDatabase(databaseId, options = {}) {
    const { authHeader } = await this.resolveCredentials(options);
    if (!databaseId) return { results: [] };
    // Without an integration secret the zero-setup connection reads it, or says it is not connected.
    if (!authHeader) {
      const { rows, more, cachedAt } = await remoteMcpClient.notionDatabaseRows(databaseId);
      return { results: rows, has_more: more, cachedAt };
    }

    const cleanDbId = databaseId.replace(/-/g, '');
    const http = this.createAxiosInstance({
      Authorization: authHeader,
      'Notion-Version': '2022-06-28',
      'Content-Type': 'application/json',
    });

    return this.execute('queryDatabase', async () => {
      const body = {};
      if (options.filter) body.filter = options.filter;
      if (options.sorts) body.sorts = options.sorts;
      body.page_size = options.pageSize || 20;
      if (options.startCursor) body.start_cursor = options.startCursor;

      const res = await http.post(`https://api.notion.com/v1/databases/${cleanDbId}/query`, body);
      return res.data;
    }, { databaseId: cleanDbId });
  }

  /** The rows of a database found by search, in the shape remoteMcpClient.notionDatabaseRows returns. */
  async databaseRows(db) {
    const { rows, ...read } = await this.readAllPages('databaseRows', async ({ cursor, size }) => {
      const res = await this.queryDatabase(db.id, { pageSize: size, startCursor: cursor });
      return { rows: res.results || [], more: Boolean(res.has_more), next: res.next_cursor };
    });
    return {
      title: (db.title || []).map((t) => t.plain_text).join(''),
      properties: Object.fromEntries(Object.entries(db.properties || {}).map(([name, p]) => [name, p.type])),
      rows: rows.map((page) => ({ url: page.url, ...Object.fromEntries(Object.entries(page.properties || {}).map(([name, p]) => [name, plainValue(p)])) })),
      ...read,
    };
  }

  /**
   * Rows that are not done in the databases named after tasks. A database without a status property
   * is left out: nothing in it says which rows are open.
   * The zero-setup search returns at most 50 pages and databases and does not say when it found more,
   * so a task database ranked below them is missed without `more` being set.
   * @returns {Promise<{ tasks: Array<{ title, status, priority, due, assignee, url, database }>, more: boolean, cachedAt?: string, partialReason?: string }>}
   *   cachedAt: when the oldest Redis copy used was read
   */
  async listOpenTasks() {
    const { authHeader } = await this.resolveCredentials();
    if (!authHeader && !(await remoteMcpClient.isConnected('notion'))) throw new Error('Notion is not connected');
    const found = await this.search('task', { pageSize: 50, filter: { property: 'object', value: 'database' } });
    const all = (found?.results || []).filter((r) => r.object === 'database');
    const databases = all.slice(0, MAX_TASK_DATABASES);
    const read = [];
    // One at a time: a refused call closes the shared Notion session and would fail the others too.
    for (const db of databases) read.push(authHeader ? await this.databaseRows(db) : await remoteMcpClient.notionDatabaseRows(db.id));
    const partialReason = read.find((db) => db.partialReason === 'page_failed')?.partialReason;
    return { tasks: read.flatMap(openTasks), more: all.length > databases.length || Boolean(found?.has_more) || read.some((db) => db.more), cachedAt: read.map((db) => db.cachedAt).filter(Boolean).sort()[0], ...(partialReason ? { partialReason } : {}) };
  }

  /** A page's dates and its direct children, in the shape remoteMcpClient.notionPageOutline returns. */
  async pageOutline(pageId) {
    const page = await this.getPageContent(pageId, { allBlocks: true });
    return {
      url: page.url,
      title: page.title,
      editedAt: page.last_edited_time || null,
      children: page.blocks.filter((b) => ['child_page', 'child_database'].includes(b.type))
        .map((b) => ({ type: b.type === 'child_page' ? 'page' : 'database', id: b.id, title: b[b.type]?.title || 'Untitled' })),
      nested: page.blocks.some((b) => b.has_children && !['child_page', 'child_database'].includes(b.type)),
    };
  }

  /** One database with its rows, found by its ID. */
  async readDatabase(databaseId) {
    const { authHeader } = await this.resolveCredentials();
    if (!authHeader) return remoteMcpClient.notionDatabaseRows(databaseId);
    const http = this.createAxiosInstance({ Authorization: authHeader, 'Notion-Version': '2022-06-28' });
    const { data } = await this.execute('readDatabase', () => http.get(`https://api.notion.com/v1/databases/${databaseId}`), { databaseId });
    return this.databaseRows(data);
  }

  /**
   * One page with its subpages and the open tasks of the databases in them, level by level.
   * Fails when the page itself cannot be read; anything below it that cannot be read is named.
   * @param {string} pageId
   * @returns {Promise<{ title: string, url: string|null, pages: Array<{ title, url, editedAt }>, tasks: object[], unread: string[],
   *   notReached: number, otherDatabases: string[], partialDatabases: string[], firstViewOnly: boolean, nested: boolean }>}
   *   notReached: pages and databases beyond the limits; otherDatabases: those without a status column;
   *   firstViewOnly: rows hidden by a database's first view are missing; nested: some blocks hold more that was not opened
   */
  async readSection(pageId) {
    const { authHeader } = await this.resolveCredentials();
    if (!authHeader && !(await remoteMcpClient.isConnected('notion'))) throw new Error('Notion is not connected');
    const outline = (id) => (authHeader ? this.pageOutline(id) : remoteMcpClient.notionPageOutline(id));
    const section = { pages: [], tasks: [], unread: [], notReached: 0, otherDatabases: [], partialDatabases: [], firstViewOnly: false, nested: false };
    const seen = new Set([pageId.replace(/-/g, '')]);
    const queue = [{ type: 'page', id: pageId, title: '' }];
    let databases = 0;
    // One at a time: a refused call closes the shared Notion session and would fail the others too.
    for (let i = 0; i < queue.length; i += 1) {
      const { type, id, title } = queue[i];
      if (type === 'page' ? section.pages.length >= MAX_SECTION_PAGES : databases >= MAX_SECTION_DATABASES) {
        section.notReached += 1;
        continue;
      }
      try {
        if (type === 'database') {
          databases += 1;
          const db = await this.readDatabase(id);
          const tasks = sectionTasks(db);
          if (tasks) section.tasks.push(...tasks);
          else section.otherDatabases.push(db.title || title);
          if (tasks && db.more) section.partialDatabases.push(db.title || title);
          if (!authHeader) section.firstViewOnly = true;
        } else {
          const { children, nested, ...page } = await outline(id);
          section.pages.push(page);
          section.nested ||= Boolean(nested);
          for (const child of children) {
            const key = child.id.replace(/-/g, '');
            if (!seen.has(key)) queue.push(child);
            seen.add(key);
          }
        }
      } catch (err) {
        if (i === 0) throw err;
        recordHandledError('integrations.clients.NotionClient.readSection', err);
        section.unread.push(title);
      }
    }
    return { title: section.pages[0].title, url: section.pages[0].url, ...section };
  }

  /**
   * Lists workspace users for team discovery.
   * @param {Record<string, any>} options
   */
  async listUsers(options = {}) {
    const { authHeader } = await this.resolveCredentials(options);
    if (!authHeader) return [];

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      'Notion-Version': '2022-06-28',
    });

    return this.execute('listUsers', async () => {
      const res = await http.get('https://api.notion.com/v1/users?page_size=50');
      return res.data?.results || [];
    });
  }
}

export const notionClient = new NotionClient();
export default notionClient;
