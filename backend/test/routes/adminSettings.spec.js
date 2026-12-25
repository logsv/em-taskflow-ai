import settingsService, { maskSecret, isMasked } from '../../src/services/settingsService.js';
import databaseService from '../../src/db/postgres.js';
import { githubClient } from '../../src/integrations/clients/GitHubClient.js';
import { slackClient } from '../../src/integrations/clients/SlackClient.js';

describe('SettingsService & Admin Settings Management', () => {
  let savedEnv;

  beforeEach(async () => {
    savedEnv = { ...process.env };
    // Reset in-memory settings for clean test state
    databaseService.inMemoryAppSettings = {};
    settingsService.cachedRawSettings = null;
    settingsService.initialized = false;

    // Spy on databaseService to keep SettingsService unit tests 100% in-memory and isolated
    spyOn(databaseService, 'getAllAppSettings').and.callFake(async () => {
      const map = {};
      for (const [k, v] of Object.entries(databaseService.inMemoryAppSettings)) {
        map[k] = { value: v.value, source: v.source, updated_at: v.updated_at };
      }
      return map;
    });

    spyOn(databaseService, 'getAppSetting').and.callFake(async (key, defVal = null) => {
      const found = databaseService.inMemoryAppSettings[key];
      return found || (defVal != null ? { key, value: defVal, source: 'default' } : null);
    });

    spyOn(databaseService, 'setAppSetting').and.callFake(async (key, value, source = 'database') => {
      const record = { key, value, source, updated_at: new Date().toISOString() };
      databaseService.inMemoryAppSettings[key] = record;
      return record;
    });
  });

  afterEach(async () => {
    databaseService.inMemoryAppSettings = {};
    settingsService.cachedRawSettings = null;
    settingsService.initialized = false;
    process.env = savedEnv;
  });

  describe('Secret Masking & Detection Utilities', () => {
    it('should mask GitHub personal access tokens correctly', () => {
      const masked = maskSecret('ghp_abcdef1234567890XYZ');
      expect(masked).toBe('ghp_******0XYZ');
      expect(isMasked(masked)).toBe(true);
    });

    it('should mask Notion internal integration secrets correctly', () => {
      const masked = maskSecret('secret_abcdef1234567890XYZ');
      expect(masked).toBe('secret_******0XYZ');
      expect(isMasked(masked)).toBe(true);
    });

    it('should mask general long tokens correctly', () => {
      const masked = maskSecret('mySuperSecretToken123456');
      expect(masked).toContain('******');
      expect(isMasked(masked)).toBe(true);
    });

    it('should identify unmasked plaintext strings as not masked', () => {
      expect(isMasked('ghp_validplaintexttoken1234')).toBe(false);
      expect(isMasked('https://company.atlassian.net')).toBe(false);
    });
  });

  describe('Auto-Migration & Database Seeding', () => {
    it('should auto-migrate and seed settings from env when DB is empty', async () => {
      const masked = await settingsService.getMaskedSettings();
      expect(masked).toBeDefined();
      expect(masked.llm).toBeDefined();
      expect(masked.mcp).toBeDefined();
      expect(masked.metadata.llmSource).toBe('migrated_env');
      expect(masked.metadata.mcpSource).toBe('migrated_env');
    });

    it('should update settings and persist with database source', async () => {
      const updated = await settingsService.updateSettings({
        llm: {
          defaultProvider: 'ollama',
          defaultModel: 'mistral:latest',
          temperature: 0.15,
        },
        mcp: {
          jira: {
            url: 'https://testcompany.atlassian.net',
            email: 'admin.lead@myenterprise.internal',
            apiToken: 'test_token_12345678',
          },
        },
      });

      expect(updated.llm.defaultModel).toBe('mistral:latest');
      expect(updated.llm.temperature).toBe(0.15);
      expect(updated.mcp.jira.url).toBe('https://testcompany.atlassian.net');
      expect(updated.mcp.jira.email).toBe('admin.lead@myenterprise.internal');
      expect(updated.metadata.llmSource).toBe('database');
    });

    it('should preserve existing secret when receiving masked value on update', async () => {
      // First, set a known plaintext secret
      await settingsService.updateSettings({
        mcp: {
          github: {
            token: 'ghp_OriginalSecretValue9999',
            owner: 'myorg',
            repo: 'myrepo',
          },
        },
      });

      // Fetch masked settings
      const masked = await settingsService.getMaskedSettings();
      expect(masked.mcp.github.token).toContain('******');

      // Update non-secret field while sending the masked token back
      const secondUpdate = await settingsService.updateSettings({
        mcp: {
          github: {
            token: masked.mcp.github.token, // send back masked value
            owner: 'myorg-updated',
            repo: 'myrepo-updated',
          },
        },
      });

      expect(secondUpdate.mcp.github.owner).toBe('myorg-updated');
      // The underlying stored raw token must remain the original secret
      expect(settingsService.cachedRawSettings.mcp.github.token).toBe('ghp_OriginalSecretValue9999');
    });

    it('should store, mask and preserve GitHub and Notion OAuth client secrets', async () => {
      await settingsService.updateSettings({
        mcp: {
          github: { oauth: { clientId: 'gh-client', clientSecret: 'gh-oauth-secret-123456' } },
          notion: { oauth: { clientId: 'nt-client', clientSecret: 'nt-oauth-secret-123456' } },
        },
      });

      const masked = await settingsService.getMaskedSettings();
      expect(masked.mcp.github.oauth.clientId).toBe('gh-client');
      expect(masked.mcp.github.oauth.clientSecret).toContain('******');
      expect(masked.mcp.notion.oauth.clientSecret).toContain('******');
      expect(masked.mcp.github.oauth.redirectUrl).toBe('http://localhost:4000/api/mcp/github/oauth/callback');
      expect(masked.mcp.notion.oauth.redirectUrl).toBe('http://localhost:4000/api/mcp/notion/oauth/callback');

      await settingsService.updateSettings({
        mcp: {
          github: { oauth: { clientId: 'gh-client-2', clientSecret: masked.mcp.github.oauth.clientSecret } },
          notion: { oauth: masked.mcp.notion.oauth },
        },
      });

      const raw = settingsService.cachedRawSettings.mcp;
      expect(raw.github.oauth.clientId).toBe('gh-client-2');
      expect(raw.github.oauth.clientSecret).toBe('gh-oauth-secret-123456');
      expect(raw.notion.oauth.clientSecret).toBe('nt-oauth-secret-123456');
    });

    it('should reset LLM settings to .env defaults and keep the tool credentials', async () => {
      // Customize first
      await settingsService.updateSettings({
        llm: { defaultModel: 'custom-model:3b' },
        mcp: { github: { token: 'ghp_KeepThisSecret9999' } },
      });

      // Reset
      const reset = await settingsService.resetToEnvDefaults();
      expect(reset.metadata.llmSource).toBe('migrated_env');
      expect(settingsService.getCachedSettings().mcp.github.token).toBe('ghp_KeepThisSecret9999');
    });
  });

  describe('Tool credentials come only from the database', () => {
    const stored = (mcp) => {
      databaseService.inMemoryAppSettings = { llm: { value: {}, source: 'database' }, mcp: { value: mcp, source: 'database' } };
    };

    it('ignores .env values once settings are stored, and does not copy stored ones into process.env', async () => {
      process.env.GITHUB_TOKEN = 'env-token';
      process.env.SLACK_BOT_TOKEN = 'env-slack';
      stored({ github: { token: 'db-token' }, slack: { botToken: '' } });
      await settingsService.initialize();
      expect(githubClient.getCredentials().token).toBe('db-token');
      expect(slackClient.getCredentials().token).toBe('');
      expect(process.env.GITHUB_TOKEN).not.toBe('db-token');
    });

    it('reads the database once and shares one read-only copy', async () => {
      stored({ github: { token: 'db-token' } });
      await settingsService.initialize();
      await settingsService.initialize();
      expect(databaseService.getAllAppSettings).toHaveBeenCalledTimes(1);
      expect(settingsService.getCachedSettings().mcp).toBe(settingsService.getCachedSettings().mcp);
      expect(() => { settingsService.getCachedSettings().mcp.github.token = 'x'; }).toThrowError(TypeError);
    });

    it('takes over settings saved by another process, and keeps the current ones when that read fails', async () => {
      stored({ github: { token: 'db-token' } });
      await settingsService.initialize();
      stored({ github: { token: 'new-token' } });
      await settingsService.reload();
      expect(githubClient.getCredentials().token).toBe('new-token');

      databaseService.getAllAppSettings.and.rejectWith(new Error('connection refused'));
      await expectAsync(settingsService.reload()).toBeRejected();
      expect(githubClient.getCredentials().token).toBe('new-token');
    });

    it('has no credentials and refuses to save while the database is unreachable, then recovers', async () => {
      process.env.GITHUB_TOKEN = 'env-token';
      const save = spyOn(databaseService, 'setAppSettings').and.callThrough();
      databaseService.getAllAppSettings.and.rejectWith(new Error('connection refused'));
      await settingsService.initialize();
      expect(githubClient.getCredentials().token).toBe('');
      await expectAsync(settingsService.updateSettings({ mcp: { github: { token: '******' } } })).toBeRejectedWithError(/not reachable/);
      expect(save).not.toHaveBeenCalled();

      databaseService.getAllAppSettings.and.resolveTo({ llm: { value: {} }, mcp: { value: { github: { token: 'db-token' } } } });
      await settingsService.initialize();
      expect(githubClient.getCredentials().token).toBe('db-token');
    });
  });

  describe('Live Connection Testing', () => {
    it('should reject invalid Jira URL', async () => {
      const res = await settingsService.testConnection('jira', { url: 'invalid-url' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('Invalid Jira URL');
    });

    it('should report failure for unconfigured GitHub token', async () => {
      const res = await settingsService.testConnection('github', { token: '' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('No GitHub Personal Access Token');
    });

    it('should report failure for unconfigured Notion key', async () => {
      const res = await settingsService.testConnection('notion', { apiKey: '' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('No Notion API Key');
    });

    it('should report failure for unconfigured Google Calendar key', async () => {
      const res = await settingsService.testConnection('googleCalendar', { apiKey: '' });
      expect(res.success).toBe(false);
      expect(res.message).toContain('No Google Calendar API Key');
    });

    it('should handle unknown connection type', async () => {
      const res = await settingsService.testConnection('unknown_service');
      expect(res.success).toBe(false);
      expect(res.message).toContain('Unknown connection test type');
    });
  });
});
