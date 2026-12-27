/**
 * BaseIntegrationClient (GoF Adapter / Facade Pattern)
 * Standardizes HTTP communication, timeout handling, circuit breaking,
 * error normalization, and structured leveled JSON logging (Pino).
 */

import axios from 'axios';
import { recordHandledError } from '../../core/safe.js';
import { info, warn, error, debug } from '../../utils/logger.js';

/** The most records one read returns, and the most Jira and Notion allow per page. */
export const MAX_RECORDS = 1000;
export const PAGE_SIZE = 100;

export class BaseIntegrationClient {
  /**
   * @param {string} serviceName - e.g. 'github', 'jira', 'notion', 'gcal', 'slack'
   * @param {number} defaultTimeoutMs - default timeout in milliseconds
   */
  constructor(serviceName, defaultTimeoutMs = 5000) {
    this.serviceName = serviceName;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  /**
   * Safe execution wrapper with timing, structured logging, and error normalization.
   * @template T
   * @param {string} operation - e.g. 'searchIssues', 'getCalendarEvents'
   * @param {() => Promise<T>} fn - async function executing the HTTP call
   * @param {Record<string, any>} context - context metadata for logging
   * @returns {Promise<T>}
   */
  async execute(operation, fn, context = {}) {
    const startTime = Date.now();
    try {
      debug({ module: `${this.serviceName}Client`, action: operation, ...context }, `Executing ${this.serviceName}.${operation}`);
      const result = await fn();
      const durationMs = Date.now() - startTime;
      debug({ module: `${this.serviceName}Client`, action: operation, durationMs }, `${this.serviceName}.${operation} succeeded in ${durationMs}ms`);
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;
      const statusCode = err.response?.status;
      const errorMsg = err.response?.data?.message || err.response?.data?.error || err.message || 'Unknown network error';
      
      warn(
        {
          module: `${this.serviceName}Client`,
          action: operation,
          durationMs,
          statusCode,
          errorMsg,
          ...context,
        },
        `${this.serviceName}.${operation} failed (${statusCode || 'ERR'}): ${errorMsg}`
      );
      throw err;
    }
  }

  /**
   * Reads page after page until the source has no more, or `limit` records were read. A failed first
   * page throws. After that, what was read is returned with `more: true` and the reason:
   * 'limit', 'page_failed', or 'no_next_page' when the source has more but does not say where.
   * @param {string} operation
   * @param {(at: { cursor: any, size: number }) => Promise<{ rows: any[], more: boolean, next?: any }>} readPage
   * @param {{ limit?: number }} options
   * @returns {Promise<{ rows: any[], more: boolean, partialReason?: string }>}
   */
  async readAllPages(operation, readPage, { limit = MAX_RECORDS } = {}) {
    const rows = [];
    let cursor;
    for (;;) {
      let page;
      try {
        page = await readPage({ cursor, size: Math.min(PAGE_SIZE, limit - rows.length) });
      } catch (err) {
        if (cursor === undefined) throw err;
        recordHandledError(`integrations.clients.${this.serviceName}.${operation}.nextPage`, err);
        return { rows, more: true, partialReason: 'page_failed' };
      }
      rows.push(...page.rows);
      if (!page.more) return { rows, more: false };
      if (rows.length >= limit) return { rows, more: true, partialReason: 'limit' };
      if (page.rows.length === 0 || !page.next) return { rows, more: true, partialReason: 'no_next_page' };
      cursor = page.next;
    }
  }

  /**
   * Performs an HTTP GET request with standard headers and timeout.
   * @param {string} url
   * @param {Record<string, any>} config
   */
  async get(url, config = {}) {
    return axios.get(url, {
      timeout: this.defaultTimeoutMs,
      ...config,
      headers: {
        'User-Agent': 'EM-TaskFlow-AI',
        ...(config.headers || {}),
      },
    });
  }

  /**
   * Performs an HTTP POST request with standard headers and timeout.
   * @param {string} url
   * @param {any} data
   * @param {Record<string, any>} config
   */
  async post(url, data, config = {}) {
    return axios.post(url, data, {
      timeout: this.defaultTimeoutMs,
      ...config,
      headers: {
        'User-Agent': 'EM-TaskFlow-AI',
        ...(config.headers || {}),
      },
    });
  }

  /**
   * Creates a standard configured axios instance with defaults.
   * @param {Record<string, string>} headers
   * @param {number} timeout
   */
  createAxiosInstance(headers = {}, timeout = this.defaultTimeoutMs) {
    return axios.create({
      timeout,
      headers: {
        'User-Agent': 'EM-TaskFlow-AI',
        ...headers,
      },
    });
  }

  /**
   * Standard connection test result formatter.
   * @param {boolean} success
   * @param {string} message
   * @param {Record<string, any>} details
   */
  formatTestResult(success, message, details = {}) {
    return {
      success,
      message,
      service: this.serviceName,
      testedAt: new Date().toISOString(),
      ...details,
    };
  }
}

export default BaseIntegrationClient;
