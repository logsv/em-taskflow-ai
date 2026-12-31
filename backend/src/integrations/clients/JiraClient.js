/**
 * JiraClient (GoF Adapter / Facade Pattern)
 * Encapsulates Jira REST API (Cloud v3 and Server v2) communication,
 * authentication header normalization, and structured logging.
 */

import { BaseIntegrationClient, MAX_RECORDS } from './BaseIntegrationClient.js';
import settingsService from '../../services/settingsService.js';
import { swallow, recordHandledError } from '../../core/safe.js';
import { getJiraOAuthAccess } from '../../mcp/jiraOAuthProvider.js';
import { remoteMcpClient } from './RemoteMcpClient.js';

/** Where Jira keeps estimates: company-managed projects, team-managed projects, time tracking. */
const ESTIMATE_FIELDS = ['"Story Points"', '"Story point estimate"', 'originalEstimate'];

const sprintSummary = (s) => ({ id: s.id, name: s.name || null, start_date: s.startDate || null, end_date: s.endDate || null });

export class JiraClient extends BaseIntegrationClient {
  constructor() {
    super('jira', 5000);
  }

  /**
   * Resolves authentication headers and base URL.
   * @param {Record<string, any>} overrides
   */
  getCredentials(overrides = {}) {
    const raw = settingsService.getCachedSettings() || settingsService.cachedRawSettings || {};
    const jira = raw?.mcp?.jira || {};

    const url = (overrides.url !== undefined ? overrides.url : (jira.url || '')).trim();
    const token = (overrides.apiToken !== undefined ? overrides.apiToken : (overrides.token !== undefined ? overrides.token : (jira.apiToken || ''))).trim();
    const email = (overrides.email !== undefined ? overrides.email : (overrides.username !== undefined ? overrides.username : (jira.email || jira.username || ''))).trim();
    const projectKey = (overrides.projectKey !== undefined ? overrides.projectKey : (jira.projectKey || '')).trim();

    const cleanBaseUrl = url.replace(/\/rest\/api\/[23]\/?$/, '').replace(/\/$/, '');

    let authHeader = '';
    if (token) {
      if (email && !token.startsWith('Basic ') && !token.startsWith('Bearer ')) {
        authHeader = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
      } else if (token.startsWith('Basic ') || token.startsWith('Bearer ')) {
        authHeader = token;
      } else {
        authHeader = `Bearer ${token}`;
      }
    }

    return { url: cleanBaseUrl, rawUrl: url, token, email, projectKey, authHeader };
  }

  /**
   * Credentials for data calls: a connected Atlassian OAuth token (api.atlassian.com/ex/jira/<cloudId>)
   * takes precedence over the static API token, unless the caller passes explicit credentials.
   * @param {Record<string, any>} overrides
   */
  async resolveCredentials(overrides = {}) {
    const creds = this.getCredentials(overrides);
    const explicit = ['url', 'apiToken', 'token'].some((k) => overrides[k] !== undefined);
    if (explicit) return creds;
    const access = await getJiraOAuthAccess(creds.url).catch(swallow('integrations.clients.JiraClient.oauthToken', null));
    if (access?.status !== 'connected') {
      // OAuth was connected but can no longer be used: keep the API token and flag the reconnect.
      return access?.status === 'expired' || access?.status === 'error' ? { ...creds, oauthWarning: 'reconnect_required' } : creds;
    }
    return {
      ...creds,
      url: access.baseUrl,
      token: access.accessToken,
      authHeader: `Bearer ${access.accessToken}`,
      authMode: 'oauth',
    };
  }

  /**
   * Tests connection to Jira API.
   * @param {Record<string, any>} credentials
   */
  async testConnection(credentials = {}) {
    const { url, rawUrl, token, email, authHeader } = this.getCredentials(credentials);

    if (credentials.url && !credentials.url.startsWith('http://') && !credentials.url.startsWith('https://')) {
      return this.formatTestResult(false, 'Invalid Jira URL: must start with https:// or http://');
    }

    if (credentials.url === '' || credentials.email === '') {
      return this.formatTestResult(false, 'Jira Base URL or User Email cannot be empty');
    }

    if (!url) {
      return this.formatTestResult(false, 'No Jira Base URL configured');
    }

    if (!token) {
      return this.formatTestResult(false, 'No Jira API Token or Password provided');
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/json',
    });

    try {
      return await this.execute('testConnection', async () => {
        // 1. Verify user profile
        let userRes;
        try {
          userRes = await http.get(`${url}/rest/api/3/myself`);
        } catch (uErr) {
          if (uErr.response?.status && [404, 410].includes(uErr.response.status)) {
            userRes = await http.get(`${url}/rest/api/2/myself`);
          } else {
            throw uErr;
          }
        }

        const displayName = userRes.data?.displayName || userRes.data?.name || email;

        // 2. Fetch server info
        let serverTitle = 'Jira Cloud';
        try {
          const infoRes = await http.get(`${url}/rest/api/3/serverInfo`);
          serverTitle = infoRes.data?.serverTitle || infoRes.data?.version || serverTitle;
        } catch (_iErr) { recordHandledError('integrations.clients.JiraClient.testConnection', _iErr); }

        return this.formatTestResult(true, `Successfully connected to Jira as ${displayName} (${serverTitle})`, {
          user: displayName,
          email: userRes.data?.emailAddress || email,
          accountId: userRes.data?.accountId,
          serverTitle,
        });
      }, { url, email });
    } catch (err) {
      const msg = err.response?.data?.errorMessages?.[0] || err.response?.data?.message || err.message;
      return this.formatTestResult(false, `Jira connection failed: ${msg}`, { error: msg });
    }
  }

  /** True when Jira can be read: API credentials, an OAuth app token or the Atlassian MCP connection. */
  async isReadable() {
    const { url, authHeader } = await this.resolveCredentials();
    return Boolean(url && authHeader) || remoteMcpClient.isConnected('jira');
  }

  /**
   * One page of a JQL search. `searchAll` reads every page.
   * @param {string} jql
   * @param {{ maxResults?: number, nextPageToken?: string, startAt?: number } & Record<string, any>} options
   *   nextPageToken: the next page on Jira Cloud; startAt: the same on Jira Server; fields: read these as well
   */
  async searchJql(jql, options = {}) {
    const { url, authHeader, projectKey, rawUrl } = await this.resolveCredentials(options);

    // Jira Cloud refuses a search without any condition.
    let effectiveJql = jql || (projectKey ? 'order by created DESC' : 'created is not EMPTY order by created DESC');
    if (projectKey && !effectiveJql.includes('project')) {
      // ORDER BY must stay outside the brackets, or Jira rejects the query.
      const [, where, order = ''] = effectiveJql.match(/^(.*?)(\s*\border\s+by\b.*)?$/is);
      effectiveJql = `project = "${projectKey}"${where.trim() ? ` AND (${where.trim()})` : ''}${order ? ` ${order.trim()}` : ''}`;
    }

    if (!url || !authHeader) {
      // No API token or OAuth app token: use the zero-setup Atlassian MCP connection (ADR-013).
      if (await remoteMcpClient.isConnected('jira')) {
        return remoteMcpClient.jiraSearchJql(effectiveJql, { maxResults: options.maxResults || 20, siteUrl: rawUrl, nextPageToken: options.nextPageToken, fields: options.fields });
      }
      // An empty list would read as "no tickets".
      throw new Error('Jira is not connected');
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });

    return this.execute('searchJql', async () => {
      const params = {
        jql: effectiveJql,
        maxResults: options.maxResults || 20,
        fields: ['summary,status,assignee,priority,issuetype,created,updated,duedate,issuelinks,resolutiondate,description', ...(options.fields || [])].join(','),
        ...(options.nextPageToken ? { nextPageToken: options.nextPageToken } : {}),
      };
      let data;
      try {
        ({ data } = await http.get(`${url}/rest/api/3/search/jql`, { params }));
      } catch (err) {
        if (![404, 410].includes(err.response?.status)) throw err;
        // Jira Server / Data Center only has the older search.
        return (await http.get(`${url}/rest/api/2/search`, { params: { ...params, startAt: options.startAt || 0 } })).data;
      }
      if (data?.isLast !== false || options.nextPageToken) return data;
      // Jira Cloud no longer returns a total: ask for it when there is more than this page.
      const counted = await http.post(`${url}/rest/api/3/search/approximate-count`, { jql: effectiveJql.replace(/\s*\border\s+by\b.*$/is, '') })
        .catch(swallow('integrations.clients.JiraClient.searchJql.count', null));
      return Number.isFinite(counted?.data?.count) ? { ...data, total: counted.data.count } : data;
    }, { jql: effectiveJql });
  }

  /**
   * Every issue a JQL search matches, up to `limit`. Fails when the first page cannot be read.
   * @param {string} jql
   * @param {{ limit?: number, fields?: string[] }} options fields: read these as well
   * @returns {Promise<{ issues: any[], total: number, more: boolean, complete: boolean, partialReason?: string }>}
   *   `more`: Jira holds more matches than these. `complete`: Jira showed that these are all of them
   *   (it may say neither). `partialReason`: why the rest was not read (see readAllPages).
   */
  async searchAll(jql, { limit = MAX_RECORDS, fields } = {}) {
    const issues = new Map();
    let total = 0;
    let position = 0;
    let known = true;
    const read = await this.readAllPages('searchAll', async ({ cursor, size }) => {
      const page = await this.searchJql(jql, { maxResults: size, ...(fields ? { fields } : {}), ...cursor });
      if (!cursor) total = page.total ?? 0;
      position += page.issues.length;
      // A ticket changed during the read can appear on two pages. A page with nothing new ends the read.
      const rows = page.issues.filter((i) => !issues.has(i.key));
      rows.forEach((i) => issues.set(i.key, i));
      if (page.nextPageToken) return { rows, more: page.isLast !== true, next: { nextPageToken: page.nextPageToken } };
      // Jira Server sends a total and no isLast.
      if (page.isLast === undefined && Number.isFinite(page.total)) return { rows, more: issues.size < page.total, next: position < page.total ? { startAt: position } : null };
      known = typeof page.isLast === 'boolean';
      return { rows, more: page.isLast === false };
    }, { limit });
    return {
      issues: read.rows,
      total: read.more ? Math.max(total, read.rows.length) : read.rows.length,
      more: read.more,
      complete: !read.more && known,
      ...(read.partialReason ? { partialReason: read.partialReason } : {}),
    };
  }

  /**
   * Open issues matching `filter` (JQL without ORDER BY; '' for all), with the keys Jira has flagged.
   * `more` is true when Jira holds more matches than were returned, `partialReason` says why; `complete` only when Jira
   * showed that these are all of them (it may say neither); `flagsRead` is false when the
   * flags could not be read.
   * @param {string} filter
   */
  async searchOpenIssues(filter = '') {
    const open = `${filter ? `(${filter}) AND ` : ''}statusCategory != Done`;
    const [found, flagged] = await Promise.all([
      this.searchAll(`${open} ORDER BY priority DESC, created DESC`),
      // Sites without the Flagged field reject this query (400): then nothing can be flagged.
      this.searchAll(`${open} AND Flagged is not EMPTY`)
        .catch((err) => {
          recordHandledError('integrations.clients.JiraClient.searchOpenIssues.flagged', err);
          return { issues: [], failed: err.response?.status !== 400 };
        }),
    ]);
    const issues = new Map([...flagged.issues, ...found.issues].map((i) => [i.key, i]));
    return {
      issues: [...issues.values()],
      flaggedKeys: new Set(flagged.issues.map((i) => i.key)),
      flagsRead: !flagged.failed && !flagged.more,
      siteUrl: this.getCredentials().url,
      more: found.more,
      complete: found.complete,
      ...(found.partialReason ? { partialReason: found.partialReason } : {}),
    };
  }

  /**
   * Keys of the open issues that have an estimate, or null when Jira shows none of the fields that hold one.
   * A field that does not exist is refused with 400 by the REST API, but matches nothing through the
   * one-click connection, so each field is looked up first.
   * @returns {Promise<Set<string>|null>}
   */
  async getEstimatedOpenKeys() {
    const exists = await Promise.all(ESTIMATE_FIELDS.map(async (field) => {
      const { issues } = await this.searchJql(`${field} is EMPTY OR ${field} is not EMPTY`, { maxResults: 1 }).catch((err) => {
        if (err.response?.status !== 400) throw err;
        return { issues: [] };
      });
      return issues.length > 0;
    }));
    const fields = ESTIMATE_FIELDS.filter((_, i) => exists[i]);
    if (fields.length === 0) return null;
    const { issues, more } = await this.searchAll(`statusCategory != Done AND (${fields.map((f) => `${f} is not EMPTY`).join(' OR ')})`);
    if (more) throw new Error('Jira did not return every estimated ticket');
    return new Set(issues.map((i) => i.key));
  }

  /**
   * Issues of type or label "incident" that are open or were closed in the last `days` days.
   * @param {{ days?: number }} options
   */
  async getIncidents({ days = 30 } = {}) {
    const find = (kind) => this.searchAll(`(${kind}) AND (statusCategory != Done OR statusCategoryChangedDate >= -${days}d)`);
    // A site without the Incident issue type rejects a query that names it (400).
    const found = await find('issuetype = Incident OR labels = incident').catch((err) => {
      if (err.response?.status !== 400) throw err;
      return find('labels = incident');
    });
    if (found.more) throw new Error('Jira did not return every incident');
    return found.issues;
  }

  /**
   * Fetches an issue by key.
   * @param {string} issueKey
   * @param {Record<string, any>} options
   */
  async getIssue(issueKey, options = {}) {
    const { url, authHeader, rawUrl } = await this.resolveCredentials(options);
    if (!issueKey) return null;
    if (!url || !authHeader) {
      if (await remoteMcpClient.isConnected('jira')) return remoteMcpClient.jiraGetIssue(issueKey, { siteUrl: rawUrl });
      return null;
    }

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/json',
    });

    return this.execute('getIssue', async () => {
      let res;
      try {
        res = await http.get(`${url}/rest/api/3/issue/${issueKey}`);
      } catch (err) {
        if (err.response?.status && [404, 410].includes(err.response.status)) {
          res = await http.get(`${url}/rest/api/2/issue/${issueKey}`);
        } else {
          throw err;
        }
      }
      return res.data;
    }, { issueKey });
  }

  /**
   * Fetches the profile of the authenticated Jira user, or null without credentials.
   * @param {Record<string, any>} options
   */
  async getMyself(options = {}) {
    const { url, authHeader } = await this.resolveCredentials(options);
    if (!url || !authHeader) return null;

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/json',
    });

    return this.execute('getMyself', async () => {
      const res = await http.get(`${url}/rest/api/3/myself`);
      return res.data || null;
    });
  }

  /**
   * Reads the most recently completed sprints of the project's scrum board (Jira Agile REST API),
   * with each sprint's issues that are in the Done status category. The board's own estimation
   * field is returned so callers sum the points the team estimates in; no field id is assumed.
   *
   * Returns null without API credentials (the remote Atlassian MCP has no Agile API), or
   * `{ board: null, reason }` when no single scrum board can be chosen.
   * @param {{ limit?: number } & Record<string, any>} options
   */
  async getClosedSprints(options = {}) {
    const { url, authHeader, projectKey } = await this.resolveCredentials(options);
    if (!url || !authHeader) return null;
    const limit = options.limit || 5;
    const http = this.createAxiosInstance({ Authorization: authHeader, Accept: 'application/json' });
    const agile = `${url}/rest/agile/1.0`;

    return this.execute('getClosedSprints', async () => {
      const boardsRes = await http.get(`${agile}/board`, {
        params: { type: 'scrum', maxResults: 50, ...(projectKey ? { projectKeyOrId: projectKey } : {}) },
      });
      const boards = Array.isArray(boardsRes.data?.values) ? boardsRes.data.values : [];
      if (boards.length === 0) return { board: null, reason: 'no_scrum_board' };
      // With a project key Jira lists that project's boards; without one, only an unambiguous site is used.
      if (!projectKey && boards.length > 1) return { board: null, reason: 'multiple_scrum_boards' };
      const board = { id: boards[0].id, name: boards[0].name || null };

      const estimationField = await this.estimationField(http, agile, board.id);

      const closed = [];
      for (let startAt = 0, page = 0; page < 20; page += 1) {
        const res = await http.get(`${agile}/board/${board.id}/sprint`, { params: { state: 'closed', startAt, maxResults: 50 } });
        const values = Array.isArray(res.data?.values) ? res.data.values : [];
        closed.push(...values);
        if (res.data?.isLast !== false || values.length === 0) break;
        startAt += values.length;
      }
      const recent = closed
        .filter((s) => s?.completeDate)
        .sort((a, b) => new Date(b.completeDate) - new Date(a.completeDate))
        .slice(0, limit);

      const fields = ['status', 'resolutiondate', 'statuscategorychangedate', ...(estimationField ? [estimationField] : [])].join(',');
      const sprints = await Promise.all(recent.map(async (s) => {
        const issues = [];
        let total = 0;
        for (let startAt = 0, page = 0; page < 5; page += 1) {
          const res = await http.get(`${agile}/board/${board.id}/sprint/${s.id}/issue`, {
            params: { jql: 'statusCategory = Done', fields, startAt, maxResults: 100 },
          });
          const batch = Array.isArray(res.data?.issues) ? res.data.issues : [];
          issues.push(...batch);
          total = Number(res.data?.total ?? issues.length);
          if (batch.length === 0 || issues.length >= total) break;
          startAt += batch.length;
        }
        return {
          id: s.id,
          name: s.name || null,
          start_date: s.startDate || null,
          complete_date: s.completeDate,
          issues,
          complete: issues.length >= total,
        };
      }));

      return { board, estimation_field: estimationField, sprints };
    }, { projectKey });
  }

  /** The field a board estimates in, or null when it has none. */
  async estimationField(http, agile, boardId) {
    const { data } = await http.get(`${agile}/board/${boardId}/configuration`);
    return data?.estimation?.type === 'field' ? data.estimation.field?.fieldId || null : null;
  }

  /**
   * Every active sprint with its tickets.
   * @returns {Promise<{ sprints: Array<{ id, name, start_date, end_date, issues: any[], more: boolean }>,
   *   boards?: string[], estimation_field?: string|null, source: 'agile'|'search' }>}
   *   boards: set when there is not exactly one board to read, so nothing was chosen.
   *   source 'search': the one-click connection, which cannot read boards or their estimation field
   */
  async getActiveSprints() {
    const { url, authHeader, projectKey } = await this.resolveCredentials();
    if (!url || !authHeader) return this.activeSprintsFromSearch();
    const http = this.createAxiosInstance({ Authorization: authHeader, Accept: 'application/json' });
    const agile = `${url}/rest/agile/1.0`;
    const list = (operation, path, params = {}) => this.readAllPages(operation, async ({ cursor = 0, size }) => {
      const { data } = await http.get(`${agile}${path}`, { params: { ...params, startAt: cursor, maxResults: size } });
      const rows = data?.values || data?.issues || [];
      const next = cursor + rows.length;
      return { rows, more: rows.length > 0 && (Number.isFinite(data?.total) ? next < data.total : data?.isLast === false), next };
    });

    return this.execute('getActiveSprints', async () => {
      const found = await list('getActiveSprints.boards', '/board', projectKey ? { projectKeyOrId: projectKey } : {});
      // Team-managed projects have boards of type "simple", which can have sprints too.
      const boards = found.rows.filter((b) => b.type !== 'kanban');
      if (found.more) throw new Error('Jira did not return every board');
      if (boards.length !== 1) return { source: 'agile', sprints: [], boards: boards.map((b) => b.name) };
      const [board] = boards;
      const active = await list('getActiveSprints.sprints', `/board/${board.id}/sprint`, { state: 'active' }).catch((err) => {
        if (err.response?.status !== 400) throw err;
        return { rows: [] }; // the board does not use sprints
      });
      if (active.rows.length === 0) return { source: 'agile', sprints: [] };
      const estimationField = await this.estimationField(http, agile, board.id);
      const fields = ['status', ...(estimationField ? [estimationField] : [])].join(',');
      const sprints = await Promise.all(active.rows.map(async (s) => {
        const tickets = await list('getActiveSprints.issues', `/board/${board.id}/sprint/${s.id}/issue`, { fields });
        return { ...sprintSummary(s), issues: tickets.rows, more: tickets.more };
      }));
      return { source: 'agile', sprints, estimation_field: estimationField };
    }, { projectKey });
  }

  /** The same from a ticket search: tickets carry their sprints in a field whose ID differs per site. */
  async activeSprintsFromSearch() {
    const jql = 'sprint in openSprints()';
    const [sample] = (await this.searchJql(jql, { maxResults: 1, fields: ['*all'] })).issues;
    if (!sample) return { source: 'search', sprints: [] };
    const isSprint = (v) => Array.isArray(v) && v.some((s) => s?.boardId !== undefined && s.name && s.state);
    const field = Object.keys(sample.fields || {}).find((name) => isSprint(sample.fields[name]));
    if (!field) throw new Error('Jira did not say which sprint its tickets are in');
    const { issues, more } = await this.searchAll(jql, { fields: [field] });
    const active = new Map();
    for (const issue of issues) {
      // A ticket also lists the closed sprints it was in.
      for (const s of (issue.fields?.[field] || []).filter((x) => x.state === 'active')) {
        if (!active.has(s.id)) active.set(s.id, { ...sprintSummary(s), issues: [], more });
        active.get(s.id).issues.push(issue);
      }
    }
    return { source: 'search', sprints: [...active.values()] };
  }

  /**
   * Searches users for team discovery.
   * @param {string} query
   * @param {Record<string, any>} options
   */
  async searchUsers(query = '', options = {}) {
    const { url, authHeader } = await this.resolveCredentials(options);
    if (!url || !authHeader) return [];

    const http = this.createAxiosInstance({
      Authorization: authHeader,
      Accept: 'application/json',
    });

    return this.execute('searchUsers', async () => {
      let res;
      try {
        res = await http.get(`${url}/rest/api/3/user/search`, {
          params: { query, maxResults: options.maxResults || 50 },
        });
      } catch (uErr) {
        if (uErr.response?.status && [404, 410].includes(uErr.response.status)) {
          res = await http.get(`${url}/rest/api/3/users/search`, {
            params: { maxResults: options.maxResults || 50 },
          });
        } else {
          throw uErr;
        }
      }
      return Array.isArray(res.data) ? res.data : [];
    }, { query });
  }
}

export const jiraClient = new JiraClient();
export default jiraClient;
