import axios from 'axios';
import databaseService from '../db/postgres.js';
import settingsService from './settingsService.js';
import { githubClient } from '../integrations/clients/GitHubClient.js';
import { jiraClient } from '../integrations/clients/JiraClient.js';
import { info, warn, error } from '../utils/logger.js';
import { swallow, recordHandledError } from '../core/safe.js';

// Accounts that commit or review but are not people. "[bot]" logins are matched separately.
const BOT_LOGINS = new Set([
  'claude', 'copilot', 'copilot-swe-agent', 'cursoragent', 'devin-ai-integration', 'coderabbitai',
  'gemini-code-assist', 'google-labs-jules', 'github-actions', 'dependabot', 'renovate', 'renovate-bot',
  'snyk-bot', 'web-flow',
]);
const BOT_EMAILS = new Set(['noreply@anthropic.com', 'cursoragent@cursor.com']);

const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** True for bots and AI coding accounts. Judged on login, account type or email, never on a person's name. */
export function isBotAccount({ login, type, email } = {}) {
  return type === 'Bot' || norm(login).includes('[bot]') || BOT_LOGINS.has(norm(login)) || BOT_EMAILS.has(norm(email));
}

const emailsOf = (m) => [m.email, m.jiraEmail, m.gcalEmail].map(norm).filter(Boolean);

/** How strongly two records describe the same person; 0 means they do not. */
function matchStrength(record, entry) {
  const emails = emailsOf(record);
  const entryEmails = emailsOf(entry);
  if (entryEmails.some((e) => emails.includes(e))) return 4;
  if (entry.calendarOnly) return 0;
  const same = (key) => !!norm(entry[key]) && norm(entry[key]) === norm(record[key]);
  if (same('jiraAccountId') || same('githubUsername')) return emails.length ? 3 : 2;
  // A shared name is only a match when no account or email says they are different people.
  const differs = (key) => !!norm(entry[key]) && !!norm(record[key]) && norm(entry[key]) !== norm(record[key]);
  const conflict = differs('jiraAccountId') || differs('githubUsername') || (emails.length > 0 && entryEmails.length > 0);
  return same('displayName') && !conflict ? 1 : 0;
}

const FILLABLE = ['email', 'githubUsername', 'jiraEmail', 'jiraAccountId', 'gcalEmail', 'notionName', 'track', 'currentLevel', 'targetLevel', 'tenureMonths', 'skills'];

/** Fill the blanks of `target` from `source`; values already there win. */
function fillFrom(target, source) {
  // A handle is a stand-in for a name until a source gives the real one.
  const placeholder = !target.displayName || norm(target.displayName) === norm(target.githubUsername);
  if (placeholder && source.displayName) target.displayName = source.displayName;
  for (const key of FILLABLE) if (target[key] === undefined || target[key] === null || target[key] === '') target[key] = source[key];
  target.aliases = Array.from(new Set([...(target.aliases || []), ...(source.aliases || [])].filter(Boolean)));
}

/**
 * Merge people found in the tools with each other and with the stored roster, by email, Jira account,
 * GitHub login, then name. Bots are skipped. Entries marked `calendarOnly` never add a person: meetings
 * include people outside the team.
 * @param {Array<object>} entries
 * @param {Array<object>} [stored] current roster rows
 * @returns {Array<object>} records to save (stored rows nobody matched are left out, so left untouched)
 */
export function mergeRosterEntries(entries, stored = []) {
  const records = stored.map((m) => ({ record: { ...m }, stored: true, touched: false }));
  const ordered = [...entries.filter((e) => !e.calendarOnly), ...entries.filter((e) => e.calendarOnly)];
  for (const entry of ordered) {
    if (isBotAccount({ login: entry.githubUsername, email: entry.email })) continue;
    const matches = records
      .map((r) => ({ r, strength: matchStrength(r.record, entry) }))
      .filter((m) => m.strength > 0)
      .sort((a, b) => b.strength - a.strength || Number(b.r.stored) - Number(a.r.stored));
    if (matches.length === 0) {
      const { calendarOnly, ...person } = entry;
      if (!calendarOnly && (entry.email || entry.githubUsername || entry.jiraAccountId || entry.displayName)) {
        records.push({ record: { ...person, aliases: [...(entry.aliases || [])] }, stored: false, touched: true });
      }
      continue;
    }
    const target = matches[0].r;
    fillFrom(target.record, entry);
    target.touched = true;
    // This entry may connect two people found separately (one by email, one by login).
    for (const { r, strength } of matches.slice(1)) {
      if (r.stored || strength < 2) continue;
      fillFrom(target.record, r.record);
      records.splice(records.indexOf(r), 1);
    }
  }
  return records.filter((r) => r.touched).map((r) => r.record);
}

class IdentityService {
  constructor() {
    this.cachedMembers = [];
    this.lastSyncedAt = null;
  }

  /**
   * Resolve an engineer by name, alias, GitHub handle, or email.
   */
  async resolveMember(query) {
    if (!query || typeof query !== 'string') return null;
    const cleanQuery = query.trim().toLowerCase();

    const members = await this.getAllMembers();
    if (members.length === 0) return null;

    // 1. Exact matches
    let match = members.find((m) =>
      m.displayName?.toLowerCase() === cleanQuery ||
      m.id?.toLowerCase() === cleanQuery ||
      m.email?.toLowerCase() === cleanQuery ||
      m.githubUsername?.toLowerCase() === cleanQuery ||
      m.githubUsername?.toLowerCase() === cleanQuery.replace(/^@/, '') ||
      m.jiraEmail?.toLowerCase() === cleanQuery ||
      m.gcalEmail?.toLowerCase() === cleanQuery ||
      (m.aliases && m.aliases.some((a) => a.toLowerCase() === cleanQuery || a.toLowerCase() === cleanQuery.replace(/^@/, '')))
    );

    if (match) return match;

    // 2. Partial / Substring / First Name matches
    match = members.find((m) =>
      m.displayName?.toLowerCase().includes(cleanQuery) ||
      cleanQuery.includes(m.displayName?.toLowerCase().split(' ')[0] || '___') ||
      (m.githubUsername && cleanQuery.includes(m.githubUsername.toLowerCase())) ||
      (m.aliases && m.aliases.some((a) => a.toLowerCase().includes(cleanQuery) || cleanQuery.includes(a.toLowerCase())))
    );

    return match || null;
  }

  /**
   * Extracts member mentions from natural language query and resolves handles.
   * e.g. "Review Alex's PRs" -> resolves Alex -> { github: 'alex-dev99', jira: 'alex.williams@...', ... }
   */
  /**
   * Roster members a piece of text refers to, by whole-word match on display name, first name,
   * GitHub handle, alias or email (never substrings: "on" must not match "Jonathan").
   * @returns {Promise<Array<object>>} distinct members, best evidence first
   */
  async findMemberCandidates(text) {
    if (!text || typeof text !== 'string') return [];
    const members = await this.getAllMembers();
    if (!members || members.length === 0) return [];
    const lower = text.toLowerCase();
    // A reply that is exactly one member's name means that member, even when another shares the handle.
    const exact = members.filter((m) => m.displayName?.toLowerCase() === lower.trim());
    if (exact.length === 1) return exact;
    const words = new Set(lower.replace(/[^a-z0-9@._-]+/g, ' ').split(/\s+/).filter((w) => w.length >= 2).map((w) => w.replace(/^@/, '').replace(/[._-]+$/, '')));
    const hasPhrase = (phrase) => !!phrase && new RegExp(`(^|[^a-z0-9])${phrase.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(lower);
    const scored = [];
    for (const m of members) {
      let score = 0;
      if (hasPhrase(m.displayName)) score = 3;
      else if ([m.email, m.githubUsername, m.jiraEmail, m.gcalEmail].some((v) => v && words.has(String(v).toLowerCase()))) score = 3;
      else if ((m.aliases || []).some((a) => a && a.length >= 3 && hasPhrase(a))) score = 2;
      else {
        const first = String(m.displayName || '').split(/\s+/)[0].toLowerCase();
        if (first.length >= 3 && words.has(first)) score = 1;
      }
      if (score > 0) scored.push({ m, score });
    }
    scored.sort((x, y) => y.score - x.score);
    if (scored.length > 1 && scored[0].score > scored[1].score) return [scored[0].m];
    return scored.map((x) => x.m);
  }

  /** The single member the text refers to, or null when none or more than one match. */
  async resolveMemberFromText(text) {
    const candidates = await this.findMemberCandidates(text);
    return candidates.length === 1 ? candidates[0] : null;
  }

  /**
   * Fetches the exact username / handle for a given tool from DB.
   * @param {string} query - Name, alias, email, or NLP phrase
   * @param {'github' | 'jira' | 'notion' | 'gcal'} toolName
   * @returns {Promise<string | null>}
   */
  async getToolUsernameForMember(query, toolName) {
    const member = (await this.resolveMember(query)) || (await this.resolveMemberFromText(query));
    if (!member) return null;

    switch (toolName) {
      case 'github':
        return member.githubUsername || member.displayName?.split(' ')[0] || null;
      case 'jira':
        return member.jiraAccountId || member.jiraEmail || member.email || null;
      case 'notion':
        return member.notionName || member.displayName || null;
      case 'gcal':
        return member.gcalEmail || member.email || null;
      default:
        return member.displayName || null;
    }
  }

  /**
   * The roster profile of the deployment owner (the only user who can sign in), matched exactly on the
   * owner's configured identity: PRIMARY_ADMIN_EMAIL, the Google Calendar / Jira account email, or the
   * GitHub owner. Returns null when none of them is configured or none is on the roster (never a guess).
   * @returns {Promise<object|null>}
   */
  async getOwnerMember() {
    const raw = settingsService.cachedRawSettings || settingsService.getCachedSettings?.() || {};
    const emails = [
      process.env.PRIMARY_ADMIN_EMAIL,
      raw.mcp?.googleCalendar?.calendarId,
      process.env.GOOGLE_CALENDAR_ID,
      raw.mcp?.jira?.email,
      process.env.JIRA_USER_EMAIL,
    ].filter((v) => typeof v === 'string' && v.includes('@')).map((v) => v.trim().toLowerCase());
    const githubOwners = [process.env.GITHUB_OWNER, raw.mcp?.github?.owner]
      .filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim().toLowerCase());
    if (emails.length === 0 && githubOwners.length === 0) return null;

    const members = await this.getAllMembers();
    const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : null);
    for (const email of emails) {
      const m = members.find((x) => [x.email, x.jiraEmail, x.gcalEmail].some((v) => lower(v) === email));
      if (m) return m;
    }
    for (const owner of githubOwners) {
      const m = members.find((x) => lower(x.githubUsername) === owner);
      if (m) return m;
    }
    return null;
  }

  /**
   * Retrieves default Engineering Manager / Lead profile from DB.
   */
  async getDefaultManagerOrAdmin() {
    const members = await this.getAllMembers();
    if (!members || members.length === 0) return null;
    return members.find((m) => m.track === 'ENGINEERING_MANAGEMENT' || m.currentLevel?.startsWith('M') || m.currentLevel?.includes('STAFF')) || members[0];
  }

  async getAllMembers() {
    try {
      const members = await databaseService.getTeamMembers();
      this.cachedMembers = members;
      return members;
    } catch (err) {
      warn('Failed to load team members from database', { err: err.message });
      return this.cachedMembers;
    }
  }

  async getTeamMembers() {
    return this.getAllMembers();
  }

  /**
   * 1-Click Auto-Discovery & Cross-Source Reconciliation
   */
  async autoDiscoverAndSync(options = {}) {
    await settingsService.initialize();
    const rawSettings = settingsService.cachedRawSettings;
    const entries = [];
    const addOrMerge = (entry) => entries.push(entry);

    // 0. Purge legacy mock/dummy fixtures before reconciling real identities
    await databaseService.purgeMockTeamMembers().catch(swallow('services.identityService.autoDiscoverAndSync'));

    // 0. Primary Administrator & Lead Profile Auto-Resolution
    const isDummyEmail = (email) => {
      if (!email || typeof email !== 'string') return true;
      const lower = email.toLowerCase().trim();
      return (
        lower.includes('placeholder') ||
        lower.includes('testcompany.com') ||
        lower.includes('example.com') ||
        lower.includes('myenterprise') ||
        lower.includes('acme') ||
        lower.includes('dummy') ||
        lower === 'primary' ||
        lower === 'lead@testcompany.com' ||
        lower === 'alex@company.com' ||
        lower === 'admin@acme.corp' ||
        lower === 'admin.lead@myenterprise.internal' ||
        lower.endsWith('.internal') ||
        lower.endsWith('.corp') ||
        lower.endsWith('@company.internal')
      );
    };

    const isDummyOwner = (owner) => {
      if (!owner || typeof owner !== 'string') return true;
      const lower = owner.toLowerCase().trim();
      return (
        lower.includes('placeholder') ||
        lower.includes('dummy') ||
        lower === 'owner' ||
        lower === 'mock' ||
        lower === 'org' ||
        lower === 'myorg' ||
        lower === 'myorg-updated' ||
        lower === 'acme-corp' ||
        lower === 'acme'
      );
    };

    const rawGcal = rawSettings.mcp?.googleCalendar?.calendarId || process.env.GOOGLE_CALENDAR_ID;
    const rawJiraEmail = rawSettings.mcp?.jira?.email || process.env.JIRA_USER_EMAIL;
    const rawGhOwner = process.env.GITHUB_OWNER || rawSettings.mcp?.github?.owner;

    const primaryGcal = (rawGcal && rawGcal.includes('@') && !isDummyEmail(rawGcal)) ? rawGcal : null;
    const primaryJiraEmail = (rawJiraEmail && rawJiraEmail.includes('@') && !isDummyEmail(rawJiraEmail)) ? rawJiraEmail : null;
    const primaryGhOwner = (rawGhOwner && !isDummyOwner(rawGhOwner)) ? rawGhOwner : null;

    const primaryEmail = primaryGcal || primaryJiraEmail || ((process.env.PRIMARY_ADMIN_EMAIL && !isDummyEmail(process.env.PRIMARY_ADMIN_EMAIL)) ? process.env.PRIMARY_ADMIN_EMAIL : '');
    const primaryAdminName = process.env.PRIMARY_ADMIN_NAME || process.env.EM_LEAD_NAME || (primaryEmail ? primaryEmail.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : (primaryGhOwner || ''));
    const primaryJiraAccountId = process.env.JIRA_ACCOUNT_ID || rawSettings.mcp?.jira?.accountId || '';

    if (primaryEmail || primaryGhOwner) {
      const aliasSet = new Set([
        primaryAdminName,
        primaryAdminName.split(' ')[0],
        primaryGhOwner,
        primaryGhOwner ? `@${primaryGhOwner}` : null,
        primaryEmail,
        primaryEmail ? primaryEmail.split('@')[0] : null,
      ].filter(Boolean));

      addOrMerge({
        id: `mem_${(primaryEmail || primaryGhOwner).split('@')[0].replace(/[^a-z0-9]/gi, '_')}`,
        displayName: primaryAdminName,
        email: primaryEmail || '',
        githubUsername: primaryGhOwner || '',
        jiraEmail: primaryJiraEmail || primaryEmail || '',
        jiraAccountId: primaryJiraAccountId,
        gcalEmail: primaryGcal || primaryEmail || '',
        notionName: primaryAdminName,
        track: 'ENGINEERING_MANAGEMENT',
        aliases: Array.from(aliasSet),
      });
    }

    // 1. Harvest from GitHub (GitHubClient: connected OAuth token first, then the PAT)
    const ghCreds = await githubClient.resolveCredentials().catch(swallow('services.identityService.githubCredentials', null));
    if (ghCreds?.authHeader) {
      try {
        const ghUser = await githubClient.getAuthenticatedUser().catch(swallow('services.identityService.autoDiscoverAndSync', null));

        if (ghUser?.login) {
          addOrMerge({
            id: `mem_gh_${ghUser.login.toLowerCase()}`,
            displayName: ghUser.name || ghUser.login,
            email: ghUser.email || primaryEmail,
            githubUsername: ghUser.login,
            aliases: [ghUser.name, ghUser.login, `@${ghUser.login}`].filter(Boolean),
          });
        }

        if (ghCreds.owner && ghCreds.repo) {
          // Fetch contributors
          const contributors = await githubClient.getContributors().catch(swallow('services.identity', []));

          for (const c of contributors) {
            if (c.login && !isBotAccount(c)) {
              addOrMerge({
                id: `mem_gh_${c.login.toLowerCase()}`,
                displayName: c.login,
                githubUsername: c.login,
                aliases: [c.login, `@${c.login}`],
              });
            }
          }

          // Fetch recent commit authors for real names & emails
          const commits = await githubClient.getCommits().catch(swallow('services.identity', []));

          for (const item of commits) {
            const author = item.commit?.author;
            const ghLogin = item.author?.login;
            if (author?.email && !author.email.includes('noreply.github.com') && !isBotAccount({ ...item.author, email: author.email })) {
              addOrMerge({
                id: `mem_${author.email.split('@')[0].replace(/[^a-z0-9]/gi, '_')}`,
                displayName: author.name || ghLogin || 'Engineer',
                email: author.email,
                githubUsername: ghLogin || null,
                aliases: [author.name, ghLogin, author.email.split('@')[0]].filter(Boolean),
              });
            }
          }
        }
      } catch (err) {
        warn('GitHub auto-discovery encountered an error', { err: err.message });
      }
    }

    // 2. Harvest from Jira (JiraClient: connected Atlassian OAuth token first, then the API token)
    const jiraCreds = await jiraClient.resolveCredentials().catch(swallow('services.identityService.jiraCredentials', null));
    if (jiraCreds?.authHeader && jiraCreds.url && jiraCreds.url.includes('http')) {
      try {
        // Try /rest/api/3/myself
        const me = await jiraClient.getMyself().catch(swallow('services.identityService.autoDiscoverAndSync', null));
        if (me?.accountId) {
          addOrMerge({
            id: `mem_jira_${me.accountId.replace(/[^a-z0-9]/gi, '_')}`,
            displayName: me.displayName || primaryAdminName,
            email: me.emailAddress || primaryJiraEmail || primaryEmail,
            jiraEmail: me.emailAddress || primaryJiraEmail || primaryEmail,
            jiraAccountId: me.accountId,
            aliases: [me.displayName, me.emailAddress].filter(Boolean),
          });
        }

        // Searchable assignees (/rest/api/3/user/search, falling back to /users/search)
        const users = await jiraClient.searchUsers(' ', { maxResults: 50 }).catch(swallow('services.identity', []));

        for (const u of users) {
          if (u.accountType === 'atlassian' && u.emailAddress) {
            addOrMerge({
              id: `mem_jira_${u.accountId || u.emailAddress.split('@')[0]}`,
              displayName: u.displayName || u.emailAddress.split('@')[0],
              email: u.emailAddress,
              jiraEmail: u.emailAddress,
              jiraAccountId: u.accountId,
              aliases: [u.displayName, u.emailAddress.split('@')[0]].filter(Boolean),
            });
          }
        }
      } catch (err) {
        warn('Jira auto-discovery encountered an error', { err: err.message });
      }
    }

    // 3. Harvest from Google Calendar
    const gcalApiKey = rawSettings.mcp?.googleCalendar?.apiKey || process.env.GOOGLE_CALENDAR_API_KEY || '';
    const gcalId = rawSettings.mcp?.googleCalendar?.calendarId || process.env.GOOGLE_CALENDAR_ID || 'primary';
    if (gcalApiKey && !gcalApiKey.includes('placeholder')) {
      try {
        const isOAuth = gcalApiKey.startsWith('ya29.') || gcalApiKey.startsWith('Bearer ') || gcalApiKey.length > 80;
        const headers = isOAuth ? { Authorization: gcalApiKey.startsWith('Bearer ') ? gcalApiKey : `Bearer ${gcalApiKey}` } : {};
        const reqParams = {
          maxResults: 50,
          singleEvents: true,
          orderBy: 'startTime',
          timeMin: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
          timeMax: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
          ...(isOAuth ? {} : { key: gcalApiKey }),
        };

        const res = await axios.get(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(gcalId)}/events`,
          { params: reqParams, headers, timeout: 4500 }
        ).catch(swallow('services.identity', { data: { items: [] } }));

        for (const evt of (res.data?.items || [])) {
          if (Array.isArray(evt.attendees)) {
            for (const att of evt.attendees) {
              if (att.email && !att.email.includes('calendar.google.com') && !att.resource) {
                addOrMerge({
                  id: `mem_gcal_${att.email.split('@')[0].replace(/[^a-z0-9]/gi, '_')}`,
                  displayName: att.displayName || att.email.split('@')[0],
                  email: att.email,
                  gcalEmail: att.email,
                  calendarOnly: true,
                  aliases: [att.displayName, att.email].filter(Boolean),
                });
              }
            }
          }
        }
      } catch (err) {
        warn('Google Calendar auto-discovery encountered an error', { err: err.message });
      }
    }

    // 4. Harvest from Slack
    const slackBotToken = rawSettings.mcp?.slack?.botToken || process.env.SLACK_BOT_TOKEN || '';
    if (slackBotToken && !slackBotToken.includes('placeholder')) {
      try {
        const slackRes = await axios.get('https://slack.com/api/users.list', {
          headers: { Authorization: `Bearer ${slackBotToken}` },
          timeout: 4500,
        }).catch(swallow('services.identity', { data: { members: [] } }));

        for (const su of (slackRes.data?.members || [])) {
          if (!su.is_bot && !su.deleted && su.profile?.email) {
            addOrMerge({
              id: `mem_slack_${su.id}`,
              displayName: su.profile.real_name || su.real_name || su.name,
              email: su.profile.email,
              aliases: [su.real_name, su.name, su.profile.display_name, su.profile.email].filter(Boolean),
            });
          }
        }
      } catch (err) {
        warn('Slack auto-discovery encountered an error', { err: err.message });
      }
    }

    // 5. Harvest from Notion
    if (rawSettings.mcp?.notion?.apiKey || process.env.NOTION_API_KEY) {
      try {
        const apiKey = (rawSettings.mcp?.notion?.apiKey || process.env.NOTION_API_KEY || '').trim();
        const notionRes = await axios.get('https://api.notion.com/v1/users', {
          headers: { Authorization: `Bearer ${apiKey}`, 'Notion-Version': '2022-06-28' },
          timeout: 4500,
        }).catch(swallow('services.identity', { data: { results: [] } }));

        for (const nu of (notionRes.data?.results || [])) {
          if (nu.type === 'person' && nu.person?.email) {
            addOrMerge({
              id: `mem_notion_${nu.id.slice(0, 8)}`,
              displayName: nu.name || nu.person.email.split('@')[0],
              email: nu.person.email,
              notionName: nu.name,
              aliases: [nu.name, nu.person.email.split('@')[0]].filter(Boolean),
            });
          }
        }
      } catch (err) {
        warn('Notion auto-discovery encountered an error', { err: err.message });
      }
    }

    // In test suites only when explicitly requested via options, supply sample fixtures
    if (options.seedFixtures) {
      addOrMerge({
        id: 'mem_alex',
        displayName: 'Alex Williams',
        email: 'alex.williams@company.internal',
        aliases: ['Alex', 'alexw', 'eng_alex', 'alex-dev99'],
        githubUsername: 'alex-dev99',
        jiraEmail: 'alex.williams@company.internal',
        gcalEmail: 'alex.williams@company.internal',
        notionName: 'Alex Williams',
        currentLevel: 'L4_MID',
        targetLevel: 'L5_SENIOR',
        track: 'INDIVIDUAL_CONTRIBUTOR',
      });
      addOrMerge({
        id: 'mem_sarah',
        displayName: 'Sarah Chen',
        email: 'sarah.chen@company.internal',
        aliases: ['Sarah', 'sarahc', 'eng_sarah', 'sarah-c'],
        githubUsername: 'sarah-c',
        jiraEmail: 'sarah.chen@company.internal',
        gcalEmail: 'sarah.chen@company.internal',
        notionName: 'Sarah Chen',
        currentLevel: 'L5_SENIOR',
        targetLevel: 'M1_EM',
        track: 'ENGINEERING_MANAGEMENT',
      });
      addOrMerge({
        id: 'mem_taylor',
        displayName: 'Taylor Morgan',
        email: 'taylor.morgan@company.internal',
        aliases: ['Taylor', 'taylorm', 'eng_taylor', 'taylor-dev'],
        githubUsername: 'taylor-dev',
        jiraEmail: 'taylor.morgan@company.internal',
        gcalEmail: 'taylor.morgan@company.internal',
        notionName: 'Taylor Morgan',
        currentLevel: 'L6_STAFF',
        targetLevel: 'L7_PRINCIPAL',
        track: 'INDIVIDUAL_CONTRIBUTOR',
      });
    }

    // Upsert all discovered members into PostgreSQL
    const savedMembers = [];
    for (const entry of mergeRosterEntries(entries, await this.getAllMembers())) {
      // Levels and tenure pass through as given (null = unknown); the upsert keeps values the owner entered.
      const saved = await databaseService.upsertTeamMember(entry);
      savedMembers.push(saved);
    }

    this.cachedMembers = savedMembers;
    this.lastSyncedAt = new Date().toISOString();
    info(`✅ Auto-discovered and synchronized ${savedMembers.length} team member(s) into database`);

    return {
      syncedCount: savedMembers.length,
      syncedAt: this.lastSyncedAt,
      members: savedMembers,
    };
  }
}

const identityService = new IdentityService();
export default identityService;
