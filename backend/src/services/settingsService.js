import fs from 'fs';
import path from 'path';
import { loadDotenv } from '../core/dotenvLoad.js';
import axios from 'axios';
import databaseService from '../db/postgres.js';
import { config } from '../config.js';
import { info, warn, error } from '../utils/logger.js';
import { closeJiraMcp } from '../mcp/jira.js';
import { closeNotionMcp } from '../mcp/notion.js';
import { closeGithubMcp } from '../mcp/github.js';
import { closeSlackMcp } from '../mcp/slack.js';
import { closeGoogleMcp } from '../mcp/google.js';
import { importGoogleOAuthClientFromEnv, saveGoogleOAuthClient } from '../mcp/googleOAuthProvider.js';
import { resetChatModel } from '../llm/index.js';
import { DEFAULT_CHAT_MODEL, DEFAULT_AVAILABLE_CHAT_MODELS, DEFAULT_EMBEDDING_MODEL, isLegacyDefaultChatModel, isRetiredChatModel } from '../llm/models.js';
import { cacheInvalidator } from '../cache/cacheInvalidator.js';
import { forgetConnections } from '../mcp/oauthStore.js';
import { listenForCredentialChanges, SETTINGS_KEY } from '../db/repositories/connectionChanges.js';
import { swallow, recordHandledError } from '../core/safe.js';
import { AppError } from '../core/errors.js';

export function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '';
  const trimmed = secret.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length <= 8) return '******';
  if (trimmed.startsWith('ghp_')) {
    return `ghp_******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('secret_')) {
    return `secret_******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('ntn_')) {
    return `ntn_******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('sk-')) {
    return `sk-******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('xoxb-')) {
    return `xoxb-******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('xapp-')) {
    return `xapp-******${trimmed.slice(-4)}`;
  }
  if (trimmed.startsWith('xoxp-')) {
    return `xoxp-******${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 3)}******${trimmed.slice(-4)}`;
}

export function isMasked(value) {
  if (!value || typeof value !== 'string') return false;
  return value.includes('******') || value.includes('••••') || value.includes('•');
}

const JIRA_OAUTH_DEFAULT_REDIRECT = 'http://localhost:4000/api/mcp/jira/oauth/callback';
const GITHUB_OAUTH_DEFAULT_REDIRECT = 'http://localhost:4000/api/mcp/github/oauth/callback';
const NOTION_OAUTH_DEFAULT_REDIRECT = 'http://localhost:4000/api/mcp/notion/oauth/callback';

/** Merges an OAuth client block; a masked client secret keeps the stored one. */
function mergeOAuthClient(incoming = {}, current = {}, defaultRedirect = '') {
  return {
    clientId: incoming?.clientId ?? current?.clientId ?? '',
    clientSecret: isMasked(incoming?.clientSecret)
      ? (current?.clientSecret ?? '')
      : (incoming?.clientSecret ?? current?.clientSecret ?? ''),
    redirectUrl: incoming?.redirectUrl || current?.redirectUrl || defaultRedirect,
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

class SettingsService {
  constructor() {
    this.cachedRawSettings = null;
    this.initialized = false;
  }

  /**
   * Load-time migration: a stored default that is still the old shipped default
   * (never chosen by the owner) moves to the current default, and dropdown entries
   * for models that are no longer installed are dropped.
   */
  migrateLegacyModelSettings(rawSettings) {
    const llm = rawSettings?.llm;
    if (!llm) return false;
    let changed = false;
    const envDefault = this.getDefaultEnvSettings().llm.defaultModel;
    const target = isLegacyDefaultChatModel(envDefault) ? DEFAULT_CHAT_MODEL : envDefault;
    if (isLegacyDefaultChatModel(llm.defaultModel) && llm.defaultModel !== target) {
      info('Migrating legacy default chat model in stored settings', { from: llm.defaultModel, to: target });
      llm.defaultModel = target;
      changed = true;
    }
    if (Array.isArray(llm.availableModels)) {
      const kept = llm.availableModels.filter((m) => !isRetiredChatModel(m) && m !== DEFAULT_EMBEDDING_MODEL);
      if (!kept.includes(llm.defaultModel)) kept.unshift(llm.defaultModel);
      if (kept.length !== llm.availableModels.length || kept.some((m, i) => m !== llm.availableModels[i])) {
        llm.availableModels = kept;
        changed = true;
      }
    }
    return changed;
  }

  sanitizeSettings(rawSettings) {
    const jira = rawSettings?.mcp?.jira;
    if (jira && (!jira.oauth?.redirectUrl || jira.oauth.redirectUrl.includes(':5001'))) {
      jira.oauth = { ...jira.oauth, redirectUrl: JIRA_OAUTH_DEFAULT_REDIRECT };
    }
    return rawSettings;
  }

  /** Make `settings` the one copy every request reads. The tool part is read-only until the next save. */
  setCurrent(settings) {
    this.cachedRawSettings = { ...settings, mcp: deepFreeze(settings.mcp) };
    this.applyToRuntimeConfig(this.cachedRawSettings);
    return this.cachedRawSettings;
  }

  /** LLM defaults from .env with no tool credentials: used when the database cannot be read. */
  settingsWithoutTools() {
    return {
      ...this.getDefaultEnvSettings(),
      mcp: { jira: {}, github: {}, notion: {}, googleCalendar: {}, slack: {} },
    };
  }

  /**
   * Load settings from the database once. When the database cannot be read, integrations have no
   * credentials (never the .env ones) and the next call tries again.
   */
  async initialize() {
    if (this.initialized && this.cachedRawSettings) return this.cachedRawSettings;

    this.watchForChanges();
    try {
      await this.loadFromDatabase();
      info('✅ SettingsService initialized with database configuration');
    } catch (err) {
      recordHandledError('services.settingsService.initialize', err);
      this.setCurrent(this.settingsWithoutTools());
    }
    return this.cachedRawSettings;
  }

  async loadFromDatabase() {
    const stored = await this.seedMissingSettings(await databaseService.getAllAppSettings());
    const settings = structuredClone({ llm: stored.llm.value || {}, mcp: stored.mcp.value || {} });
    const before = JSON.stringify(settings);
    this.migrateLegacyModelSettings(settings);
    this.sanitizeSettings(settings);
    if (JSON.stringify(settings) !== before) {
      await databaseService.setAppSettings([
        { key: 'llm', value: settings.llm, source: stored.llm.source },
        { key: 'mcp', value: settings.mcp, source: stored.mcp.source },
      ]).catch(swallow('services.settingsService.initialize'));
    }
    await importGoogleOAuthClientFromEnv().catch(swallow('services.settingsService.importGoogleClient'));
    this.setCurrent({
      ...settings,
      metadata: {
        llmSource: stored.llm.source || 'database',
        mcpSource: stored.mcp.source || 'database',
        llmUpdatedAt: stored.llm.updated_at,
        mcpUpdatedAt: stored.mcp.updated_at,
      },
    });
    this.initialized = true;
  }

  /** Another process saved settings: replace the shared copy. The current one stays if the read fails. */
  async reload() {
    await this.loadFromDatabase();
    resetChatModel();
    await this.closeToolClients();
  }

  /** The API and the worker each hold a copy; PostgreSQL tells them when the other one changed it. */
  watchForChanges() {
    if (this.stopWatching || process.env.NODE_ENV === 'test') return;
    this.stopWatching = listenForCredentialChanges({
      onChange: (key) => (key === SETTINGS_KEY ? this.reload() : forgetConnections(key)),
      onConnect: () => {
        forgetConnections();
        return this.reload();
      },
    });
  }

  /** Close cached MCP clients so the next call picks up the new credentials. */
  async closeToolClients() {
    for (const close of [closeJiraMcp, closeNotionMcp, closeGithubMcp, closeSlackMcp, closeGoogleMcp]) {
      await close().catch(swallow('services.settingsService.closeToolClients'));
    }
  }

  getCachedSettings() {
    if (!this.cachedRawSettings) {
      this.cachedRawSettings = this.settingsWithoutTools();
    }
    return this.cachedRawSettings;
  }

  reloadEnvFromDisk() {
    try {
      const envPaths = [
        path.resolve(process.cwd(), '.env'),
        path.resolve(process.cwd(), '../.env'),
        path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../.env'),
        path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../.env'),
      ];
      for (const p of envPaths) {
        if (fs.existsSync(p)) {
          loadDotenv({ path: p, override: true });
        }
      }
    } catch (_e) { recordHandledError('services.settingsService.reloadEnvFromDisk', _e); }
  }

  /** Values from .env. The tool part is only used to fill an empty database (seedMissingSettings). */
  getDefaultEnvSettings() {
    this.reloadEnvFromDisk();
    return {
      llm: {
        defaultProvider: process.env.LLM_DEFAULT_PROVIDER || process.env.LLM_PROVIDER || 'ollama',
        defaultModel: process.env.LLM_DEFAULT_MODEL || process.env.OLLAMA_MODEL || process.env.DEFAULT_LLM_MODEL || DEFAULT_CHAT_MODEL,
        availableModels: [...DEFAULT_AVAILABLE_CHAT_MODELS],
        temperature: process.env.LLM_TEMPERATURE !== undefined ? Number(process.env.LLM_TEMPERATURE) : 0.2,
        ollama: {
          baseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434',
          enabled: process.env.LLM_OLLAMA_ENABLED !== 'false',
        },
        openai: {
          apiKey: process.env.OPENAI_API_KEY || '',
          baseUrl: process.env.LLM_OPENAI_BASE_URL || 'https://api.openai.com/v1',
          enabled: process.env.LLM_OPENAI_ENABLED === 'true',
        },
        anthropic: {
          apiKey: process.env.ANTHROPIC_API_KEY || '',
          baseUrl: process.env.LLM_ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1',
          enabled: process.env.LLM_ANTHROPIC_ENABLED === 'true',
        },
        google: {
          apiKey: process.env.GOOGLE_API_KEY || '',
          baseUrl: process.env.LLM_GOOGLE_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
          enabled: process.env.LLM_GOOGLE_ENABLED === 'true',
        },
      },
      mcp: {
        jira: {
          url: process.env.JIRA_BASE_URL || process.env.JIRA_URL || '',
          email: process.env.JIRA_USER_EMAIL || process.env.JIRA_USERNAME || '',
          apiToken: process.env.JIRA_API_TOKEN || process.env.JIRA_MCP_TOKEN || '',
          mcpUrl: process.env.JIRA_MCP_URL || 'https://mcp.atlassian.com/v1/mcp/authv2',
          projectKey: process.env.JIRA_PROJECT_KEY || '',
          oauth: {
            clientId: process.env.JIRA_OAUTH_CLIENT_ID || '',
            clientSecret: process.env.JIRA_OAUTH_CLIENT_SECRET || '',
            redirectUrl: process.env.JIRA_OAUTH_REDIRECT_URL || 'http://localhost:4000/api/mcp/jira/oauth/callback',
            scope: 'read:jira-work read:jira-user offline_access',
          },
          enabled: true,
        },
        github: {
          token: process.env.GITHUB_TOKEN || '',
          owner: process.env.GITHUB_OWNER || '',
          repo: process.env.GITHUB_REPO || '',
          oauth: {
            clientId: process.env.GITHUB_OAUTH_CLIENT_ID || '',
            clientSecret: process.env.GITHUB_OAUTH_CLIENT_SECRET || '',
            redirectUrl: process.env.GITHUB_OAUTH_REDIRECT_URL || GITHUB_OAUTH_DEFAULT_REDIRECT,
          },
          enabled: true,
        },
        notion: {
          apiKey: process.env.NOTION_API_KEY || '',
          mcpUrl: process.env.NOTION_MCP_URL || '',
          okrPageId: process.env.NOTION_OKR_PAGE_ID || '',
          retroPageId: process.env.NOTION_RETRO_PAGE_ID || '',
          sopPageId: process.env.NOTION_SOP_PAGE_ID || '',
          careerPageId: process.env.NOTION_CAREER_PAGE_ID || '',
          sprintGoalsPageId: process.env.NOTION_SPRINT_GOALS_PAGE_ID || '',
          oauth: {
            clientId: process.env.NOTION_OAUTH_CLIENT_ID || '',
            clientSecret: process.env.NOTION_OAUTH_CLIENT_SECRET || '',
            redirectUrl: process.env.NOTION_OAUTH_REDIRECT_URL || NOTION_OAUTH_DEFAULT_REDIRECT,
          },
          enabled: true,
        },
        googleCalendar: {
          apiKey: process.env.GOOGLE_CALENDAR_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_CALENDAR_TOKEN || process.env.GOOGLE_OAUTH_TOKEN || '',
          calendarId: process.env.GOOGLE_CALENDAR_ID || process.env.GOOGLE_USER_EMAIL || 'primary',
          clientId: process.env.GOOGLE_CLIENT_ID || '',
          enabled: true,
        },
        slack: {
          botToken: process.env.SLACK_BOT_TOKEN || '',
          signingSecret: process.env.SLACK_SIGNING_SECRET || '',
          appToken: process.env.SLACK_APP_TOKEN || '',
          defaultChannel: process.env.SLACK_DEFAULT_CHANNEL || '#general',
          teamId: process.env.SLACK_TEAM_ID || '',
          enabled: true,
        },
      },
      metadata: {
        llmSource: 'migrated_env',
        mcpSource: 'migrated_env',
        llmUpdatedAt: new Date().toISOString(),
        mcpUpdatedAt: new Date().toISOString(),
      },
    };
  }

  /** First start only: write the settings rows the database does not have yet, from .env. */
  async seedMissingSettings(stored) {
    const missing = ['llm', 'mcp'].filter((key) => !stored[key]);
    if (missing.length === 0) return stored;
    const defaults = this.getDefaultEnvSettings();
    const saved = await databaseService.setAppSettings(
      missing.map((key) => ({ key, value: defaults[key], source: 'migrated_env' })),
    );
    info('✅ Imported initial .env configuration into PostgreSQL app_settings table', { keys: missing });
    return { ...stored, ...saved };
  }

  applyToRuntimeConfig(rawSettings) {
    if (!rawSettings) return;

    if (rawSettings.llm) {
      config.llm.defaultProvider = rawSettings.llm.defaultProvider || config.llm.defaultProvider;
      config.llm.defaultModel = rawSettings.llm.defaultModel || config.llm.defaultModel;
      if (rawSettings.llm.ollama?.baseUrl) {
        process.env.OLLAMA_BASE_URL = rawSettings.llm.ollama.baseUrl;
        if (config.llm.providers?.ollama) {
          config.llm.providers.ollama.baseUrl = rawSettings.llm.ollama.baseUrl;
        }
      }
      if (rawSettings.llm.openai?.apiKey) {
        process.env.OPENAI_API_KEY = rawSettings.llm.openai.apiKey;
      }
    }
  }

  async getMaskedSettings() {
    await this.initialize();
    const raw = this.cachedRawSettings;

    return {
      llm: {
        defaultProvider: raw.llm.defaultProvider || 'ollama',
        defaultModel: raw.llm.defaultModel || DEFAULT_CHAT_MODEL,
        availableModels: raw.llm.availableModels || [...DEFAULT_AVAILABLE_CHAT_MODELS],
        temperature: raw.llm.temperature ?? 0.2,
        ollama: {
          baseUrl: raw.llm.ollama?.baseUrl || 'http://localhost:11434',
          enabled: raw.llm.ollama?.enabled ?? true,
        },
        openai: {
          apiKey: maskSecret(raw.llm.openai?.apiKey),
          baseUrl: raw.llm.openai?.baseUrl || 'https://api.openai.com/v1',
          enabled: raw.llm.openai?.enabled ?? false,
        },
        anthropic: {
          apiKey: maskSecret(raw.llm.anthropic?.apiKey),
          baseUrl: raw.llm.anthropic?.baseUrl || 'https://api.anthropic.com/v1',
          enabled: raw.llm.anthropic?.enabled ?? false,
        },
        google: {
          apiKey: maskSecret(raw.llm.google?.apiKey),
          baseUrl: raw.llm.google?.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai',
          enabled: raw.llm.google?.enabled ?? false,
        },
      },
      mcp: {
        jira: {
          url: raw.mcp.jira?.url || '',
          email: raw.mcp.jira?.email || '',
          projectKey: raw.mcp.jira?.projectKey || '',
          apiToken: maskSecret(raw.mcp.jira?.apiToken),
          mcpUrl: raw.mcp.jira?.mcpUrl || '',
          oauth: {
            clientId: raw.mcp.jira?.oauth?.clientId || '',
            clientSecret: maskSecret(raw.mcp.jira?.oauth?.clientSecret),
            redirectUrl: raw.mcp.jira?.oauth?.redirectUrl || 'http://localhost:4000/api/mcp/jira/oauth/callback',
          },
          enabled: raw.mcp.jira?.enabled ?? true,
        },
        github: {
          token: maskSecret(raw.mcp.github?.token),
          owner: raw.mcp.github?.owner || '',
          repo: raw.mcp.github?.repo || '',
          oauth: {
            clientId: raw.mcp.github?.oauth?.clientId || '',
            clientSecret: maskSecret(raw.mcp.github?.oauth?.clientSecret),
            redirectUrl: raw.mcp.github?.oauth?.redirectUrl || GITHUB_OAUTH_DEFAULT_REDIRECT,
          },
          enabled: raw.mcp.github?.enabled ?? true,
        },
        notion: {
          apiKey: maskSecret(raw.mcp.notion?.apiKey),
          mcpUrl: raw.mcp.notion?.mcpUrl || '',
          okrPageId: raw.mcp.notion?.okrPageId || '',
          retroPageId: raw.mcp.notion?.retroPageId || '',
          sopPageId: raw.mcp.notion?.sopPageId || '',
          careerPageId: raw.mcp.notion?.careerPageId || '',
          sprintGoalsPageId: raw.mcp.notion?.sprintGoalsPageId || '',
          oauth: {
            clientId: raw.mcp.notion?.oauth?.clientId || '',
            clientSecret: maskSecret(raw.mcp.notion?.oauth?.clientSecret),
            redirectUrl: raw.mcp.notion?.oauth?.redirectUrl || NOTION_OAUTH_DEFAULT_REDIRECT,
          },
          enabled: raw.mcp.notion?.enabled ?? true,
        },
        googleCalendar: {
          apiKey: maskSecret(raw.mcp.googleCalendar?.apiKey),
          calendarId: raw.mcp.googleCalendar?.calendarId || 'primary',
          clientId: raw.mcp.googleCalendar?.clientId || '',
          enabled: raw.mcp.googleCalendar?.enabled ?? true,
        },
        slack: {
          botToken: maskSecret(raw.mcp.slack?.botToken),
          signingSecret: maskSecret(raw.mcp.slack?.signingSecret),
          appToken: maskSecret(raw.mcp.slack?.appToken),
          defaultChannel: raw.mcp.slack?.defaultChannel || '#general',
          teamId: raw.mcp.slack?.teamId || '',
          enabled: raw.mcp.slack?.enabled ?? true,
        },
      },
      metadata: raw.metadata || {
        llmSource: 'database',
        mcpSource: 'database',
        llmUpdatedAt: new Date().toISOString(),
        mcpUpdatedAt: new Date().toISOString(),
      },
    };
  }

  async updateSettings(incoming) {
    await this.initialize();
    // Without the stored values a save would replace every masked secret with an empty one.
    if (!this.initialized) throw new AppError('DEPENDENCY_UNAVAILABLE', 'Settings cannot be saved: the database is not reachable.');
    const current = this.cachedRawSettings;

    // Merge LLM Settings
    const updatedLlm = {
      defaultProvider: incoming.llm?.defaultProvider || current.llm.defaultProvider || 'ollama',
      defaultModel: incoming.llm?.defaultModel || current.llm.defaultModel || DEFAULT_CHAT_MODEL,
      availableModels: incoming.llm?.availableModels || current.llm.availableModels || [...DEFAULT_AVAILABLE_CHAT_MODELS],
      temperature: incoming.llm?.temperature ?? current.llm.temperature ?? 0.2,
      ollama: {
        baseUrl: incoming.llm?.ollama?.baseUrl || current.llm.ollama?.baseUrl || 'http://localhost:11434',
        enabled: incoming.llm?.ollama?.enabled ?? current.llm.ollama?.enabled ?? true,
      },
      openai: {
        apiKey: isMasked(incoming.llm?.openai?.apiKey) ? current.llm.openai?.apiKey : incoming.llm?.openai?.apiKey ?? current.llm.openai?.apiKey,
        baseUrl: incoming.llm?.openai?.baseUrl || current.llm.openai?.baseUrl || 'https://api.openai.com/v1',
        enabled: incoming.llm?.openai?.enabled ?? current.llm.openai?.enabled ?? false,
      },
      anthropic: {
        apiKey: isMasked(incoming.llm?.anthropic?.apiKey) ? current.llm.anthropic?.apiKey : incoming.llm?.anthropic?.apiKey ?? current.llm.anthropic?.apiKey,
        baseUrl: incoming.llm?.anthropic?.baseUrl || current.llm.anthropic?.baseUrl || 'https://api.anthropic.com/v1',
        enabled: incoming.llm?.anthropic?.enabled ?? current.llm.anthropic?.enabled ?? false,
      },
      google: {
        apiKey: isMasked(incoming.llm?.google?.apiKey) ? current.llm.google?.apiKey : incoming.llm?.google?.apiKey ?? current.llm.google?.apiKey,
        baseUrl: incoming.llm?.google?.baseUrl || current.llm.google?.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai',
        enabled: incoming.llm?.google?.enabled ?? current.llm.google?.enabled ?? false,
      },
    };

    // Merge MCP Settings
    const updatedMcp = {
      jira: {
        url: incoming.mcp?.jira?.url || current.mcp.jira?.url || '',
        email: incoming.mcp?.jira?.email || current.mcp.jira?.email || '',
        projectKey: incoming.mcp?.jira?.projectKey || current.mcp.jira?.projectKey || '',
        apiToken: isMasked(incoming.mcp?.jira?.apiToken) ? current.mcp.jira?.apiToken : incoming.mcp?.jira?.apiToken ?? current.mcp.jira?.apiToken,
        mcpUrl: incoming.mcp?.jira?.mcpUrl || current.mcp.jira?.mcpUrl || '',
        oauth: {
          clientId: incoming.mcp?.jira?.oauth?.clientId ?? current.mcp.jira?.oauth?.clientId ?? '',
          clientSecret: isMasked(incoming.mcp?.jira?.oauth?.clientSecret)
            ? current.mcp.jira?.oauth?.clientSecret
            : incoming.mcp?.jira?.oauth?.clientSecret ?? current.mcp.jira?.oauth?.clientSecret ?? '',
          redirectUrl: incoming.mcp?.jira?.oauth?.redirectUrl || current.mcp.jira?.oauth?.redirectUrl || 'http://localhost:4000/api/mcp/jira/oauth/callback',
        },
        enabled: incoming.mcp?.jira?.enabled ?? current.mcp.jira?.enabled ?? true,
      },
      github: {
        token: isMasked(incoming.mcp?.github?.token) ? current.mcp.github?.token : incoming.mcp?.github?.token ?? current.mcp.github?.token,
        owner: incoming.mcp?.github?.owner ?? current.mcp.github?.owner ?? '',
        repo: incoming.mcp?.github?.repo ?? current.mcp.github?.repo ?? '',
        oauth: mergeOAuthClient(incoming.mcp?.github?.oauth, current.mcp.github?.oauth, GITHUB_OAUTH_DEFAULT_REDIRECT),
        enabled: incoming.mcp?.github?.enabled ?? current.mcp.github?.enabled ?? true,
      },
      notion: {
        apiKey: isMasked(incoming.mcp?.notion?.apiKey) ? current.mcp.notion?.apiKey : incoming.mcp?.notion?.apiKey ?? current.mcp.notion?.apiKey,
        mcpUrl: incoming.mcp?.notion?.mcpUrl || current.mcp.notion?.mcpUrl || '',
        okrPageId: incoming.mcp?.notion?.okrPageId ?? current.mcp.notion?.okrPageId ?? '',
        retroPageId: incoming.mcp?.notion?.retroPageId ?? current.mcp.notion?.retroPageId ?? '',
        sopPageId: incoming.mcp?.notion?.sopPageId ?? current.mcp.notion?.sopPageId ?? '',
        careerPageId: incoming.mcp?.notion?.careerPageId ?? current.mcp.notion?.careerPageId ?? '',
        sprintGoalsPageId: incoming.mcp?.notion?.sprintGoalsPageId ?? current.mcp.notion?.sprintGoalsPageId ?? '',
        oauth: mergeOAuthClient(incoming.mcp?.notion?.oauth, current.mcp.notion?.oauth, NOTION_OAUTH_DEFAULT_REDIRECT),
        enabled: incoming.mcp?.notion?.enabled ?? current.mcp.notion?.enabled ?? true,
      },
      googleCalendar: {
        apiKey: isMasked(incoming.mcp?.googleCalendar?.apiKey) ? current.mcp.googleCalendar?.apiKey : incoming.mcp?.googleCalendar?.apiKey ?? current.mcp.googleCalendar?.apiKey,
        calendarId: incoming.mcp?.googleCalendar?.calendarId || current.mcp.googleCalendar?.calendarId || 'primary',
        clientId: incoming.mcp?.googleCalendar?.clientId ?? current.mcp.googleCalendar?.clientId ?? '',
        enabled: incoming.mcp?.googleCalendar?.enabled ?? current.mcp.googleCalendar?.enabled ?? true,
      },
      slack: {
        botToken: isMasked(incoming.mcp?.slack?.botToken) ? current.mcp.slack?.botToken : incoming.mcp?.slack?.botToken ?? current.mcp.slack?.botToken,
        signingSecret: isMasked(incoming.mcp?.slack?.signingSecret) ? current.mcp.slack?.signingSecret : incoming.mcp?.slack?.signingSecret ?? current.mcp.slack?.signingSecret,
        appToken: isMasked(incoming.mcp?.slack?.appToken) ? current.mcp.slack?.appToken : incoming.mcp?.slack?.appToken ?? current.mcp.slack?.appToken,
        defaultChannel: incoming.mcp?.slack?.defaultChannel || current.mcp.slack?.defaultChannel || '#general',
        teamId: incoming.mcp?.slack?.teamId || current.mcp.slack?.teamId || '',
        enabled: incoming.mcp?.slack?.enabled ?? current.mcp.slack?.enabled ?? true,
      },
    };

    const combined = {
      llm: updatedLlm,
      mcp: updatedMcp,
      metadata: {
        ...current.metadata,
        llmUpdatedAt: new Date().toISOString(),
        mcpUpdatedAt: new Date().toISOString(),
      },
    };
    this.sanitizeSettings(combined);
    const googleClient = incoming.mcp?.googleCalendar?.oauth;
    if (googleClient?.clientId && googleClient.clientSecret && !isMasked(googleClient.clientSecret)) {
      await saveGoogleOAuthClient(googleClient);
    }

    // Save to Database
    const { llm: llmRec, mcp: mcpRec } = await databaseService.setAppSettings([
      { key: 'llm', value: updatedLlm, source: 'database' },
      { key: 'mcp', value: updatedMcp, source: 'database' },
    ]);

    this.setCurrent({
      llm: updatedLlm,
      mcp: updatedMcp,
      metadata: {
        llmSource: 'database',
        mcpSource: 'database',
        llmUpdatedAt: llmRec?.updated_at || new Date().toISOString(),
        mcpUpdatedAt: mcpRec?.updated_at || new Date().toISOString(),
      },
    });
    resetChatModel();

    await this.closeToolClients();

    // Invalidate multi-tier caches on credential rotation
    cacheInvalidator.invalidateAll().catch(swallow('services.settingsService.updateSettings'));

    info('✅ Settings saved to database and hot-reloaded into active runtime');
    return this.getMaskedSettings();
  }

  /** Restore the LLM defaults. Tool credentials live only in the database and are kept. */
  async resetToEnvDefaults() {
    await this.initialize();
    const { llm, metadata } = this.getDefaultEnvSettings();
    await databaseService.setAppSettings([{ key: 'llm', value: llm, source: 'env_default' }]);
    this.setCurrent({
      llm,
      mcp: this.cachedRawSettings.mcp,
      metadata: { ...this.cachedRawSettings.metadata, llmSource: metadata.llmSource, llmUpdatedAt: metadata.llmUpdatedAt },
    });
    resetChatModel();
    cacheInvalidator.invalidateAll().catch(swallow('services.settingsService.resetToEnvDefaults'));
    info('🔄 Restored LLM settings to .env defaults');
    return this.getMaskedSettings();
  }

  /**
   * Test connection to a specific provider
   */
  async testConnection(type, credentials = {}) {
    const startTime = Date.now();
    await this.initialize();
    const raw = this.cachedRawSettings;

    try {
      if (type === 'ollama') {
        let baseUrl = credentials.baseUrl || raw.llm.ollama?.baseUrl || process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
        try {
          let res;
          try {
            res = await axios.get(`${baseUrl}/api/tags`, { timeout: 3500 });
          } catch (firstErr) {
            if (baseUrl.includes('localhost:11434')) {
              try {
                res = await axios.get('http://host.docker.internal:11434/api/tags', { timeout: 3500 });
                baseUrl = 'http://host.docker.internal:11434';
              } catch (_dockerErr) {
                throw firstErr;
              }
            } else {
              throw firstErr;
            }
          }
          const models = res.data?.models || [];
          return {
            success: true,
            latencyMs: Date.now() - startTime,
            message: `Connected to Ollama (${models.length} model(s) available: ${models.map((m) => m.name).slice(0, 3).join(', ')})`,
            models: models.map((m) => m.name),
          };
        } catch (err) {
          return {
            success: false,
            latencyMs: Date.now() - startTime,
            message: `Ollama is offline or unreachable at ${baseUrl}. Ensure Ollama is running ('ollama serve') or check port.`,
          };
        }
      }

      if (type === 'openai') {
        const apiKey = (isMasked(credentials.apiKey) || !credentials.apiKey)
          ? (raw.llm.openai?.apiKey || process.env.OPENAI_API_KEY)
          : credentials.apiKey;
        if (!apiKey) {
          return { success: false, latencyMs: 0, message: 'No OpenAI API Key configured' };
        }
        const baseUrl = credentials.baseUrl || raw.llm.openai?.baseUrl || 'https://api.openai.com/v1';
        try {
          await axios.get(`${baseUrl}/models`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            timeout: 4000,
          });
          return { success: true, latencyMs: Date.now() - startTime, message: 'Connected to OpenAI API' };
        } catch (err) {
          return {
            success: false,
            latencyMs: Date.now() - startTime,
            message: `OpenAI verification error (${err.response?.status || 'network'}): ${err.response?.data?.error?.message || err.message}`,
          };
        }
      }

      if (type === 'anthropic') {
        const apiKey = (isMasked(credentials.apiKey) || !credentials.apiKey)
          ? (raw.llm.anthropic?.apiKey || process.env.ANTHROPIC_API_KEY)
          : credentials.apiKey;
        if (!apiKey) {
          return { success: false, latencyMs: 0, message: 'No Anthropic API Key configured' };
        }
        return { success: true, latencyMs: Date.now() - startTime, message: 'Anthropic credentials formatted and ready' };
      }

      if (type === 'google') {
        const apiKey = (isMasked(credentials.apiKey) || !credentials.apiKey)
          ? (raw.llm.google?.apiKey || process.env.GOOGLE_API_KEY)
          : credentials.apiKey;
        if (!apiKey) {
          return { success: false, latencyMs: 0, message: 'No Google Gemini API Key configured' };
        }
        return { success: true, latencyMs: Date.now() - startTime, message: 'Google Gemini credentials formatted and ready' };
      }

      if (type === 'jira') {
        const { jiraClient } = await import('../integrations/clients/JiraClient.js');
        const token = isMasked(credentials.apiToken)
          ? raw.mcp.jira?.apiToken
          : credentials.apiToken;
        const res = await jiraClient.testConnection({ ...credentials, apiToken: token });
        return {
          success: res.success,
          latencyMs: Date.now() - startTime,
          message: res.message,
          ...res,
        };
      }

      if (type === 'github') {
        const { githubClient } = await import('../integrations/clients/GitHubClient.js');
        const token = isMasked(credentials.token)
          ? raw.mcp.github?.token
          : credentials.token;
        const res = await githubClient.testConnection({ ...credentials, token });
        return {
          success: res.success,
          latencyMs: Date.now() - startTime,
          message: res.message,
          ...res,
        };
      }

      if (type === 'notion') {
        const { notionClient } = await import('../integrations/clients/NotionClient.js');
        const apiKey = isMasked(credentials.apiKey)
          ? raw.mcp.notion?.apiKey
          : credentials.apiKey;
        const res = await notionClient.testConnection({ ...credentials, apiKey });
        return {
          success: res.success,
          latencyMs: Date.now() - startTime,
          message: res.message,
          ...res,
        };
      }

      if (type === 'googleCalendar' || type === 'google_calendar') {
        const { googleCalendarClient } = await import('../integrations/clients/GoogleCalendarClient.js');
        const apiKey = isMasked(credentials.apiKey)
          ? raw.mcp.googleCalendar?.apiKey
          : credentials.apiKey;
        const res = await googleCalendarClient.testConnection({ ...credentials, apiKey });
        return {
          success: res.success,
          latencyMs: Date.now() - startTime,
          message: res.message,
          ...res,
        };
      }

      if (type === 'slack') {
        const { slackClient } = await import('../integrations/clients/SlackClient.js');
        const botToken = isMasked(credentials.botToken)
          ? raw.mcp.slack?.botToken
          : credentials.botToken;
        const res = await slackClient.testConnection({ ...credentials, botToken });
        return {
          success: res.success,
          latencyMs: Date.now() - startTime,
          message: res.message,
          ...res,
        };
      }

      return { success: false, latencyMs: 0, message: `Unknown connection test type: ${type}` };
    } catch (err) {
      return {
        success: false,
        latencyMs: Date.now() - startTime,
        message: err?.response?.data?.message || err?.message || 'Connection test failed',
      };
    }
  }

  /**
   * Get OAuth tokens for a specific provider from DB preferences
   */
  async getOAuthTokens(provider) {
    try {
      const prefKey = `mcp.${provider}.oauth.tokens`;
      const pref = await databaseService.getPreference(prefKey);
      if (pref?.value) {
        return typeof pref.value === 'string' ? JSON.parse(pref.value) : pref.value;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Save OAuth tokens for a specific provider into DB preferences
   */
  async saveOAuthTokens(provider, tokens) {
    try {
      const prefKey = `mcp.${provider}.oauth.tokens`;
      await databaseService.setPreference(prefKey, tokens);
      return true;
    } catch {
      return false;
    }
  }
}

const settingsService = new SettingsService();
export default settingsService;
