/**
 * Which integrations a chat question can use right now, checked before any tool runs.
 *
 * For each provider (jira, github, notion):
 * - connected OAuth, or a static token/secret             → usable, no prompt
 * - static token, but the OAuth connection has expired     → usable, non-blocking "reconnect" prompt
 * - OAuth app configured but not connected / expired       → blocked, "connect" prompt with an
 *                                                            authorization URL that returns to chat
 * - nothing configured                                     → blocked, "configure in Admin" prompt
 *
 * The prompts become `authRequired` on the chat response; the chat UI shows a Connect card for each.
 * A failed check never blocks the question: it is logged and the provider is treated as usable.
 */
import { jiraClient } from '../integrations/clients/JiraClient.js';
import { githubClient } from '../integrations/clients/GitHubClient.js';
import { notionClient } from '../integrations/clients/NotionClient.js';
import { JiraOAuthProvider, getJiraOAuthAccess } from './jiraOAuthProvider.js';
import { GithubOAuthProvider, getGithubOAuthAccess } from './githubOAuthProvider.js';
import { NotionOAuthProvider, getNotionOAuthAccess } from './notionOAuthProvider.js';
import { recordHandledError } from '../core/safe.js';

export const OAUTH_PROVIDERS = ['jira', 'github', 'notion'];

const LABELS = { jira: 'Jira', github: 'GitHub', notion: 'Notion' };

const PROVIDERS = {
  jira: {
    access: () => getJiraOAuthAccess(jiraClient.getCredentials().url),
    staticAuth: () => !!jiraClient.getCredentials().authHeader && !!jiraClient.getCredentials().url,
    oauth: () => new JiraOAuthProvider(),
    oauthConfigured: (p) => !!p.oauthConfig.clientId,
  },
  github: {
    access: () => getGithubOAuthAccess(),
    staticAuth: () => !!githubClient.getCredentials().authHeader,
    oauth: () => new GithubOAuthProvider(),
    oauthConfigured: (p) => !!(p.oauthConfig.clientId && p.oauthConfig.clientSecret),
  },
  notion: {
    access: () => getNotionOAuthAccess(),
    staticAuth: () => !!notionClient.getCredentials().authHeader,
    oauth: () => new NotionOAuthProvider(),
    oauthConfigured: (p) => !!(p.oauthConfig.clientId && p.oauthConfig.clientSecret),
  },
};

/**
 * @typedef {Object} AuthRequirement
 * @property {'jira'|'github'|'notion'} provider
 * @property {string} label                  e.g. 'GitHub'
 * @property {'disconnected'|'expired'|'error'|'not_configured'} reason
 * @property {boolean} blocking              true when the provider cannot be used at all
 * @property {string|null} authorizationUrl  provider sign-in URL (returns to chat), or null
 */

async function checkProvider(name) {
  const spec = PROVIDERS[name];
  const access = await spec.access();
  if (access?.status === 'connected') return null;

  const hasStatic = spec.staticAuth();
  const oauthWasConnected = access?.status === 'expired' || access?.status === 'error';
  if (hasStatic && !oauthWasConnected) return null;

  const provider = spec.oauth();
  const configured = spec.oauthConfigured(provider);
  const reason = !configured ? 'not_configured' : (oauthWasConnected ? access.status : 'disconnected');
  const authorizationUrl = configured ? await provider.createAuthorizationUrl({ returnTo: 'chat' }) : null;
  return { provider: name, label: LABELS[name], reason, blocking: !hasStatic, authorizationUrl };
}

/**
 * @param {string[]} providers integration names a question needs
 * @returns {Promise<AuthRequirement[]>} one entry per provider that needs the user's action
 */
export async function checkIntegrationAccess(providers = []) {
  const wanted = [...new Set(providers)].filter((p) => OAUTH_PROVIDERS.includes(p));
  const results = await Promise.all(wanted.map(async (name) => {
    try {
      return await checkProvider(name);
    } catch (err) {
      recordHandledError(`mcp.integrationAuth.${name}`, err);
      return null;
    }
  }));
  return results.filter(Boolean);
}

/** Chat text for a question that cannot run because none of its integrations are usable. */
export function describeBlockedIntegrations(requirements = []) {
  const lines = requirements.map((r) => (r.reason === 'not_configured'
    ? `- **${r.label}** is not set up. Add its OAuth app or token in Admin → Settings.`
    : `- **${r.label}** ${r.reason === 'disconnected' ? 'is not connected' : 'needs to be reconnected'}. Use **Connect ${r.label}** below.`));
  const canConnect = requirements.some((r) => r.authorizationUrl);
  const next = canConnect ? "I'll ask again automatically once you connect." : 'Ask again once it is set up.';
  return `### 🔌 Connect an integration to answer this\n\nI need live data from ${requirements.map((r) => r.label).join(' and ')} for this question, and none of them can be used right now:\n\n${lines.join('\n')}\n\n${next} Nothing was estimated.`;
}
