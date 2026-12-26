/**
 * Node.js Temporal Activities for Team Auto-Discovery & Cross-Source Reconciliation.
 * Each activity harvests from a single tool API independently with retry policies.
 */

import axios from 'axios';
import { githubClient } from '../integrations/clients/GitHubClient.js';
import { jiraClient } from '../integrations/clients/JiraClient.js';
import { notionClient } from '../integrations/clients/NotionClient.js';
import { googleCalendarClient } from '../integrations/clients/GoogleCalendarClient.js';
import databaseService from '../db/postgres.js';
import settingsService from '../services/settingsService.js';
import identityService, { isBotAccount, mergeRosterEntries } from '../services/identityService.js';
import { info, warn } from '../utils/logger.js';
import { swallow, recordHandledError } from '../core/safe.js';
import { buildDoraResponse } from '../domain/dora.js';
import { oneOnOneCadence, prBlockers, ticketSignal } from '../domain/auditSignals.js';
import { measureMergedPrs } from '../utils/doraMetrics.js';
import { measureChurnPct, measureMttrHours, measureReviewHours } from '../domain/deliveryMetrics.js';
import { saveAuditMetrics } from '../cache/auditMetricsCache.js';
import { HEALTH_DAYS, readHealthHistory, recordHealthCheck, summariseHealth } from '../cache/healthHistory.js';
import { isSuppressed } from '../domain/actionItems.js';
import { getSessionsConfig } from '../config.js';

/** A connected OAuth token, or a static token that is not a placeholder. */
function hasUsableAuth(creds = {}) {
  if (!creds.authHeader) return false;
  if (creds.authMode === 'oauth') return true;
  const token = String(creds.token || '');
  return token.length > 0 && !token.includes('placeholder') && !token.includes('dummy');
}

/**
 * Activity 1: Harvest GitHub contributors & commit authors
 */
export async function fetchGitHubTeamActivity(params = {}) {
  const isTest = process.env.NODE_ENV === 'test' || process.argv.some(a => a.includes('jasmine'));
  if (isTest && !params.github_token) {
    return { source: 'github', count: 0, members: [] };
  }

  await settingsService.initialize();
  // GitHubClient resolves a connected OAuth token first, then the PAT (explicit params win).
  const overrides = {
    ...(params.github_token ? { token: params.github_token } : {}),
    ...(params.github_owner ? { owner: params.github_owner } : {}),
    ...(params.github_repo ? { repo: params.github_repo } : {}),
  };
  const creds = await githubClient.resolveCredentials(overrides);

  const members = [];
  if (!hasUsableAuth(creds) || !creds.owner || !creds.repo) {
    return { source: 'github', count: 0, members: [] };
  }

  try {
    const contributors = await githubClient.getContributors(overrides);
    for (const c of contributors) {
      if (c.login && !isBotAccount(c)) {
        members.push({
          displayName: c.login,
          githubUsername: c.login,
          aliases: [c.login, `@${c.login}`],
        });
      }
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'fetchGitHubTeamActivityContributors', err }, 'GitHub contributors harvest warning');
  }

  try {
    const commits = await githubClient.getCommits(overrides);
    for (const item of commits) {
      const author = item.author?.login || item.commit?.author?.name;
      const email = item.commit?.author?.email;
      if (author && !isBotAccount({ ...item.author, email })) {
        const login = item.author?.login || null;
        members.push({
          displayName: author,
          email: email && !email.includes('users.noreply') ? email : null,
          githubUsername: login,
          aliases: [author, login && `@${login}`].filter(Boolean),
        });
      }
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'fetchGitHubTeamActivityCommits', err }, 'GitHub commits harvest warning');
  }

  return { source: 'github', count: members.length, members };
}

/**
 * Activity 2: Harvest Jira assignees & project users
 */
export async function fetchJiraTeamActivity(params = {}) {
  const isTest = process.env.NODE_ENV === 'test' || process.argv.some(a => a.includes('jasmine'));
  if (isTest && !params.jira_token) {
    return { source: 'jira', count: 0, members: [] };
  }

  await settingsService.initialize();
  // JiraClient resolves a connected Atlassian OAuth token first, then the API token (explicit params win).
  const overrides = {
    ...(params.jira_token ? { apiToken: params.jira_token } : {}),
    ...(params.jira_email ? { email: params.jira_email } : {}),
    ...(params.jira_url ? { url: params.jira_url } : {}),
    ...(params.jira_project_key ? { projectKey: params.jira_project_key } : {}),
  };
  const creds = await jiraClient.resolveCredentials(overrides);

  const members = [];
  const staticSiteOk = creds.authMode === 'oauth' || (creds.url.includes('http') && !creds.url.includes('example.jira.com'));
  if (!hasUsableAuth(creds) || !creds.url || !staticSiteOk) {
    return { source: 'jira', count: 0, members: [] };
  }

  try {
    const users = await jiraClient.searchUsers('', { ...overrides, maxResults: 50 });
    for (const u of users) {
      if (u.accountType === 'atlassian' && u.active) {
        members.push({
          displayName: u.displayName,
          email: u.emailAddress || null,
          jiraAccountId: u.accountId,
          avatarUrl: u.avatarUrls?.['48x48'] || null,
          aliases: [u.displayName, u.emailAddress].filter(Boolean),
        });
      }
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'fetchJiraTeamActivity', err }, 'Jira users harvest warning');
  }

  return { source: 'jira', count: members.length, members };
}

/**
 * Activity 3: Harvest Notion workspace users
 */
export async function fetchNotionTeamActivity(params = {}) {
  const isTest = process.env.NODE_ENV === 'test' || process.argv.some(a => a.includes('jasmine'));
  if (isTest && !params.notion_token) {
    return { source: 'notion', count: 0, members: [] };
  }

  await settingsService.initialize();
  // NotionClient resolves a connected OAuth token first, then the integration secret.
  const overrides = params.notion_token ? { apiKey: params.notion_token } : {};
  const creds = await notionClient.resolveCredentials(overrides);

  const members = [];
  if (!hasUsableAuth({ ...creds, token: creds.apiKey })) {
    return { source: 'notion', count: 0, members: [] };
  }

  try {
    const results = await notionClient.listUsers(overrides);
    for (const u of results) {
      if (u.type === 'person' && u.person?.email) {
        members.push({
          displayName: u.name || u.person.email.split('@')[0],
          email: u.person.email,
          notionUserId: u.id,
          avatarUrl: u.avatar_url || null,
          aliases: [u.name, u.person.email].filter(Boolean),
        });
      }
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'fetchNotionTeamActivity', err }, 'Notion users harvest warning');
  }

  return { source: 'notion', count: members.length, members };
}

/**
 * Activity 4: Harvest Google Calendar attendees
 */
export async function fetchGoogleCalendarTeamActivity(params = {}) {
  const isTest = process.env.NODE_ENV === 'test' || process.argv.some(a => a.includes('jasmine'));
  if (isTest && !params.google_api_key) {
    return { source: 'gcal', count: 0, members: [] };
  }

  await settingsService.initialize();
  const rawSettings = settingsService.getCachedSettings() || settingsService.cachedRawSettings;
  const apiKey = params.google_api_key || rawSettings?.mcp?.googleCalendar?.apiKey || '';
  const calendarId = params.calendar_id || rawSettings?.mcp?.googleCalendar?.calendarId || 'primary';

  const members = [];
  if (!apiKey || apiKey.includes('placeholder') || apiKey.includes('dummy')) {
    return { source: 'gcal', count: 0, members: [] };
  }

  try {
    const isOAuth = apiKey.startsWith('ya29.') || apiKey.startsWith('Bearer ') || apiKey.length > 80;
    const headers = isOAuth ? { Authorization: apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}` } : {};
    const reqParams = {
      maxResults: 50,
      singleEvents: true,
      orderBy: 'startTime',
      timeMin: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      timeMax: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString(),
      ...(isOAuth ? {} : { key: apiKey }),
    };

    const res = await axios.get(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
      { params: reqParams, headers, timeout: 5000 }
    );

    const items = res.data?.items || [];
    const seenEmails = new Set();

    for (const evt of items) {
      if (Array.isArray(evt.attendees)) {
        for (const att of evt.attendees) {
          if (att.email && !seenEmails.has(att.email.toLowerCase()) && !att.email.includes('calendar.google.com') && !att.resource) {
            seenEmails.add(att.email.toLowerCase());
            members.push({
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
    warn({ module: 'temporalActivities', action: 'fetchGoogleCalendarTeamActivity', err }, 'Google Calendar harvest warning');
  }

  return { source: 'gcal', count: members.length, members };
}

export const fetchGCalTeamActivity = fetchGoogleCalendarTeamActivity;

/**
 * Activity 5: Reconcile all tool harvests and persist to PostgreSQL taskflow_backend
 */
export async function reconcileAndPersistTeamActivity(params = {}) {
  const harvestResults = params.harvestResults || [];

  // Ensure Primary Administrator & Lead Profile is included if configured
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

  const { googleCalendar, jira, github } = (await settingsService.initialize()).mcp;
  const calendarEmail = googleCalendar?.calendarId?.includes('@') ? googleCalendar.calendarId : null;
  const rawGcal = calendarEmail || process.env.PRIMARY_ADMIN_EMAIL || jira?.email;
  const rawGh = github?.owner;
  const primaryGcal = (rawGcal && !isDummyEmail(rawGcal)) ? rawGcal : null;
  const primaryGh = (rawGh && !isDummyOwner(rawGh)) ? rawGh : null;
  const primaryName = process.env.PRIMARY_ADMIN_NAME || process.env.EM_LEAD_NAME || (primaryGcal ? primaryGcal.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : (primaryGh || ''));

  const entries = harvestResults.flatMap((h) => h.members || []);
  if (primaryGcal || primaryGh) {
    // Levels and tenure stay unknown until the owner enters them (no assumed defaults).
    entries.unshift({
      displayName: primaryName,
      email: primaryGcal || null,
      githubUsername: primaryGh || null,
      jiraEmail: (jira?.email && !isDummyEmail(jira.email)) ? jira.email : primaryGcal,
      jiraAccountId: jira?.accountId || null,
      gcalEmail: primaryGcal || null,
      notionName: primaryName,
      track: 'ENGINEERING_MANAGEMENT',
      aliases: [primaryName, primaryName.split(' ')[0], primaryGh, primaryGh ? `@${primaryGh}` : null, primaryGcal].filter(Boolean),
    });
  }

  const roster = await databaseService.getTeamMembers();
  const members = mergeRosterEntries(entries, roster).map((m) => ({
    ...m,
    id: m.id || `mem_${(m.email || (m.githubUsername && `gh_${m.githubUsername}`) || m.jiraAccountId || m.displayName).toLowerCase().replace(/[^a-z0-9_-]/g, '_')}`,
  }));

  let persistedCount = 0;
  for (const member of members) {
    try {
      await databaseService.upsertTeamMember(member);
      persistedCount++;
    } catch (e) {
      warn({ module: 'temporalActivities', action: 'persistTeamMember', member: member.displayName, err: e }, 'Persistence warning for team member');
    }
  }

  info({ module: 'temporalActivities', action: 'reconcileAndPersistTeamActivity', persistedCount, totalFound: members.length }, `Reconciled & persisted ${persistedCount} team members into PostgreSQL`);
  return {
    status: 'SUCCESS',
    success: true,
    totalDiscovered: members.length,
    persistedCount,
    members,
  };
}

/**
 * Activity: Post confirmed message to Slack channel (Executed after Human Approval in HITL workflow)
 */
export async function postSlackMessageActivity(params = {}) {
  const { channel = '#engineering-retro', message = '', approver = 'Engineering Manager', sprintName = '' } = params;

  await settingsService.initialize();
  const rawSettings = settingsService.getCachedSettings() || settingsService.cachedRawSettings;
  const token = params.bot_token !== undefined ? params.bot_token : (rawSettings?.mcp?.slack?.botToken || '');

  if (!token || token.includes('dummy') || token.includes('placeholder') || token.includes('unconfigured')) {
    info({ module: 'temporalActivities', action: 'postSlackMessageActivitySimulated', channel, approver }, 'Slack token unconfigured; simulated HITL post');
    return {
      success: true,
      status: 'SIMULATED',
      channel,
      ts: `${Date.now()}.000100`,
      message: `[Simulated Post - Approver: ${approver}] ${message.slice(0, 100)}...`,
      postedAt: new Date().toISOString(),
    };
  }

  const cleanToken = token.trim().replace(/^Bearer\s+/i, '');
  const headers = {
    Authorization: `Bearer ${cleanToken}`,
    'Content-Type': 'application/json; charset=utf-8',
  };

  try {
    const res = await axios.post('https://slack.com/api/chat.postMessage', {
      channel,
      text: message,
    }, { headers, timeout: 5000 });

    if (res.data && res.data.ok) {
      info({ module: 'temporalActivities', action: 'postSlackMessageActivitySuccess', channel, ts: res.data.ts, approver }, 'Slack message posted successfully via Temporal HITL');
      return {
        success: true,
        status: 'SUCCESS',
        channel: res.data.channel || channel,
        ts: res.data.ts,
        approver,
        postedAt: new Date().toISOString(),
      };
    } else {
      const errorMsg = res.data?.error || 'Slack API chat.postMessage failed';
      warn({ module: 'temporalActivities', action: 'postSlackMessageActivityApiError', channel, error: errorMsg }, 'Slack API chat.postMessage returned failure');
      return {
        success: false,
        status: 'FAILED',
        channel,
        error: errorMsg,
      };
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'postSlackMessageActivityError', channel, err }, 'Slack chat.postMessage activity network error');
    return {
      success: false,
      status: 'ERROR',
      channel,
      error: err.message,
    };
  }
}

/** Below the 45 s activity timeout, which would fail the whole audit and not just this read. */
const OPTIONAL_READ_MS = 25000;

/** Reject when an optional read takes too long, so that it is reported as not measured. */
async function withDeadline(name, promise, ms = OPTIONAL_READ_MS) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} took longer than ${OPTIONAL_READ_MS / 1000} s`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Open Jira tickets that need attention. `measured` is true only when Jira answered; `complete`
 * only when every open ticket was seen, so an audit may close findings it no longer makes.
 */
async function readTicketsNeedingAttention() {
  const none = { measured: false, complete: false, tickets: [] };
  const read = async () => {
    if (!(await jiraClient.isReadable())) return none;
    const { issues, flaggedKeys, siteUrl, complete, flagsRead } = await jiraClient.searchOpenIssues();
    const overdue = !complete ? (await jiraClient.searchJql('statusCategory != Done AND duedate < startOfDay()', { maxResults: 100 })).issues : [];
    const all = new Map([...issues, ...overdue].map((i) => [i.key, i]));
    return {
      measured: true,
      complete: complete && flagsRead,
      tickets: [...all.values()].map((i) => ticketSignal(i, { flaggedKeys, siteUrl })).filter(Boolean),
    };
  };
  try {
    return await withDeadline('Reading Jira', read());
  } catch (err) {
    recordHandledError('temporal.activities.readTicketsNeedingAttention', err);
    return none;
  }
}

const NO_DORA = { measured: false, tier: null, deploymentFrequency: null, leadTimeHours: null, changeFailureRate: null, mttrHours: null, availabilityPct: null, prReviewHours: null, codeChurnPct: null, notes: {} };

const DORA_DAYS = 30;

/**
 * DORA and delivery figures for the last 30 days. Each source fails on its own: what it feeds is
 * then not measured, and `notes` says why. All reads share one deadline.
 */
async function readDoraSummary(overrides) {
  const startedAt = Date.now();
  const read = (name, promise) => withDeadline(`Reading ${name}`, promise, Math.max(0, OPTIONAL_READ_MS - (Date.now() - startedAt)))
    .then((data) => ({ ok: true, data }))
    .catch((err) => {
      recordHandledError('temporal.activities.readDoraSummary', err);
      return { ok: false, data: null };
    });
  const scope = { ...overrides, days: DORA_DAYS };
  const [events, githubIncidents, jiraIncidents, reviews, history, team] = await Promise.all([
    read('DORA events', githubClient.getDoraEvents({ ...overrides, time_window: `${DORA_DAYS}d` })),
    read('GitHub incidents', githubClient.getIncidents(scope)),
    read('Jira incidents', jiraClient.getIncidents({ days: DORA_DAYS })),
    read('reviews', githubClient.getMergedPrReviews(scope)),
    readHealthHistory(),
    databaseService.getTeamMembers().catch(swallow('temporal.activities.readDoraSummary.team', [])),
  ]);
  if (!events.ok) return NO_DORA;
  const pulls = events.data.pull_requests;
  const diffs = await read('pull request diffs', githubClient.getPullRequestDiffs(pulls, overrides));

  const m = measureMergedPrs(pulls, DORA_DAYS);
  const health = history ? summariseHealth(history) : null;
  const mttrHours = measureMttrHours([
    ...(githubIncidents.data || []).map((i) => ({ start: i.created_at, end: i.closed_at })),
    // A done issue without a resolution date has no known end, so it gives no recovery time.
    ...(jiraIncidents.data || []).map((i) => ({ start: i.fields?.created, end: i.fields?.resolutiondate || null })),
  ], health?.outages || [], DORA_DAYS);
  const review = reviews.ok ? measureReviewHours(reviews.data, new Set(team.map((t) => (t.githubUsername || '').toLowerCase()).filter(Boolean))) : null;
  const codeChurnPct = diffs.ok ? measureChurnPct(diffs.data) : null;
  const unread = [githubIncidents.ok ? null : 'GitHub', jiraIncidents.ok ? null : 'Jira'].filter(Boolean);
  const notes = {
    availability_slo: !health
      ? 'Health checks could not be read from Redis.'
      : health.checks
        ? `Backend health checks: ${(health.checks / 60).toFixed(1)} hours checked in the last ${HEALTH_DAYS} days.`
        : 'No backend health checks recorded yet.',
    ...(unread.length
      ? { mttr: `Incidents could not be read from ${unread.join(' and ')}.` }
      : mttrHours === null
        ? { mttr: `No resolved incident (GitHub label or Jira type or label "incident") and no outage in the last ${DORA_DAYS} days.` }
        : {}),
    ...(!review
      ? { pr_cycle_time: 'GitHub reviews could not be read.' }
      : review.hours === null
        ? { pr_cycle_time: `No pull request reviewed or merged by the team in the last ${DORA_DAYS} days.` }
        : review.byMerge
          ? { pr_cycle_time: `${review.byMerge} of ${review.reviewed} PRs had no review: time to merge is used.` }
          : {}),
    ...(codeChurnPct !== null ? {} : { code_churn_rate: diffs.ok ? `No lines merged in the last ${DORA_DAYS} days.` : 'Pull request diffs could not be read.' }),
  };
  const snapshots = [{ deployment_frequency: m.deploymentFrequencyPerWeek, lead_time_hours: m.leadTimeHours, change_failure_rate: m.changeFailureRatePct, mttr_hours: mttrHours }];
  const dora = buildDoraResponse(snapshots);
  return {
    measured: dora.measured,
    tier: dora.rating,
    deploymentFrequency: dora.metrics.deployment_frequency.numeric,
    leadTimeHours: dora.lead_time_hours,
    changeFailureRate: dora.change_failure_rate_pct,
    mttrHours: dora.mttr_hours,
    availabilityPct: health?.availabilityPct ?? null,
    prReviewHours: review?.hours ?? null,
    codeChurnPct,
    notes,
  };
}

/**
 * Audit Activity 1: Harvest DORA metrics & PR delivery bottlenecks
 */
export async function harvestDoraAndDeliveryActivity(params = {}) {
  try {
    await settingsService.initialize();
    const overrides = {
      ...(params.github_token ? { token: params.github_token } : {}),
      ...(params.github_owner ? { owner: params.github_owner } : {}),
      ...(params.github_repo ? { repo: params.github_repo } : {}),
    };
    // GitHubClient resolves a connected OAuth token first, then the PAT.
    const creds = await githubClient.resolveCredentials(overrides);

    let openPrs = [];
    let stalledPrsCount = 0;
    // Not measured until open PRs are read; never a default figure.
    let avgWaitHours = null;
    // True only once GitHub actually answered with the open PR list (an empty list counts).
    let measured = false;
    const githubReady = hasUsableAuth(creds) && creds.owner && creds.repo;
    const [jira, doraSummary, prStates] = await Promise.all([
      readTicketsNeedingAttention(),
      githubReady ? readDoraSummary(overrides) : NO_DORA,
      githubReady ? githubClient.getOpenPrStates(overrides).catch(swallow('temporal.activities.openPrStates', new Map())) : new Map(),
    ]);

    if (githubReady) {
      const prList = await githubClient.getPullRequests({ ...overrides, state: 'open', perPage: 100 })
        .catch(swallow('temporal.activities.harvestDoraAndDeliveryActivity', null));
      if (Array.isArray(prList)) {
        measured = true;
        const now = Date.now();
        let totalWait = 0;
        openPrs = prList.map((pr) => {
          const created = pr.created_at ? new Date(pr.created_at).getTime() : now;
          const waitHours = Number(Math.max(1, (now - created) / 3600000).toFixed(1));
          totalWait += waitHours;
          const isStalled = waitHours > 24.0;
          if (isStalled) stalledPrsCount++;
          return {
            id: `#${pr.number}`,
            title: pr.title,
            author: pr.user?.login || 'engineer',
            waitHours,
            isStalled,
            url: pr.html_url,
            blockers: prBlockers(prStates.get(pr.number)),
          };
        });
        if (openPrs.length > 0) avgWaitHours = Number((totalWait / openPrs.length).toFixed(1));
      }
    }

    return {
      source: 'dora_and_delivery',
      measured,
      openPrsCount: measured ? openPrs.length : null,
      stalledPrsCount: measured ? stalledPrsCount : null,
      avgPrReviewWaitHours: avgWaitHours,
      openPrs,
      // At the page limit there may be more open PRs, so unseen ones must not be closed.
      openPrsComplete: openPrs.length < 100,
      doraSummary,
      jiraMeasured: jira.measured,
      jiraComplete: jira.complete,
      blockedTickets: jira.tickets.filter((t) => t.kind === 'BLOCKED'),
      lateTickets: jira.tickets.filter((t) => t.kind !== 'BLOCKED'),
    };
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'harvestDoraAndDeliveryActivity', err }, 'DORA/Delivery harvest fallback');
    // Nothing was read, so nothing is reported: nulls, never zeros.
    return {
      source: 'dora_and_delivery',
      measured: false,
      error: 'DELIVERY_HARVEST_FAILED',
      openPrsCount: null,
      stalledPrsCount: null,
      avgPrReviewWaitHours: null,
      openPrs: [],
      doraSummary: NO_DORA,
      blockedTickets: [],
    };
  }
}

const CADENCE_WINDOW_DAYS = 90;

/**
 * 1-on-1 cadence from the owner's calendar; null when it cannot be read. Only
 * members who have a 1-on-1 there are judged: the roster also holds people the owner does not manage.
 */
async function readOneOnOneCadence(members) {
  try {
    const { apiKey } = await googleCalendarClient.resolveCredentials();
    if (!apiKey) return null;
    if (members.length === 0) return [];
    const at = (days) => new Date(Date.now() + days * 86400000).toISOString();
    const limit = 5000;
    const events = await googleCalendarClient.getEvents(undefined, { timeMin: at(-CADENCE_WINDOW_DAYS), timeMax: at(14), maxResults: limit });
    // A cut-off list cannot show that a 1-on-1 is missing.
    if (events.length >= limit) return null;
    return oneOnOneCadence(events, members).filter((c) => c.lastAt || c.nextAt);
  } catch (err) {
    recordHandledError('temporal.activities.readOneOnOneCadence', err);
    return null;
  }
}

/** Why no 1-on-1 could be judged, and what the owner can do about it. */
function cadenceGap(reports, calendarRead) {
  if (reports.length === 0) return 'No team members besides you. Add them in Admin → Team.';
  if (!calendarRead) return 'Google Calendar could not be read.';
  const noEmail = reports.filter((m) => !m.email && !m.gcalEmail && !m.jiraEmail).length;
  if (noEmail) return `${noEmail} of ${reports.length} team member(s) have no email, so calendar events cannot be matched. Add it in Admin → Team.`;
  return `No 1-on-1 with a team member in the last ${CADENCE_WINDOW_DAYS} days of your calendar.`;
}

/**
 * Audit Activity 2: Harvest 1-on-1 cadence & team career growth
 */
export async function harvestPeopleAndCadenceActivity(params = {}) {
  try {
    const teamMembers = databaseService.getTeamMembers ? await databaseService.getTeamMembers().catch(swallow('temporal.activities.harvestPeopleAndCadenceActivity', [])) : [];
    const owner = await identityService.getOwnerMember();
    const reports = teamMembers.filter((m) => m.id !== owner?.id);
    const fromCalendar = await readOneOnOneCadence(reports);
    const cadence = [...(fromCalendar || [])];
    // Members the calendar cannot judge are "not measured" unless a last 1-on-1 is recorded.
    const judged = new Set(cadence.map((c) => c.member.id));
    for (const m of teamMembers) {
      const last = m.last1on1Date ? new Date(m.last1on1Date).getTime() : NaN;
      if (judged.has(m.id) || Number.isNaN(last)) continue;
      const daysSince = Math.round((Date.now() - last) / 86400000);
      cadence.push({ member: m, daysSince, overdue: daysSince > 14 });
    }
    const measured = cadence;
    const overdue1on1s = cadence.filter((c) => c.overdue).map(({ member: m, daysSince }) => ({
      memberId: m.id,
      name: m.displayName,
      email: m.email,
      daysSinceLast1on1: daysSince,
      status: 'OVERDUE',
    }));

    return {
      source: 'people_and_cadence',
      measured: measured.length > 0,
      // Share of measured members whose last 1-on-1 is within 14 days; null when none is measured.
      cadenceHealth: measured.length ? `${Math.round(((measured.length - overdue1on1s.length) / measured.length) * 100)}%` : null,
      overdue1on1sCount: measured.length ? overdue1on1s.length : null,
      overdue1on1s,
      note: measured.length ? null : cadenceGap(reports, fromCalendar !== null),
      measuredMembers: measured.length,
      totalTeamMembers: teamMembers.length,
      growthOpportunities: [],
    };
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'harvestPeopleAndCadenceActivity', err }, 'People harvest failed');
    return {
      source: 'people_and_cadence',
      measured: false,
      error: 'PEOPLE_HARVEST_FAILED',
      cadenceHealth: null,
      overdue1on1sCount: null,
      overdue1on1s: [],
      measuredMembers: 0,
      totalTeamMembers: null,
      growthOpportunities: [],
    };
  }
}

/** Done and total issues of a JQL query, or null when Jira did not return them all. */
async function countDone(jql) {
  const res = await jiraClient.searchJql(jql, { maxResults: 100 });
  // A partial list would give a wrong share.
  const complete = res.issues.length === 0 || res.isLast === true || (res.isLast === undefined && res.total <= res.issues.length);
  if (!complete) return null;
  const done = res.issues.filter((i) => i.fields?.status?.statusCategory?.key === 'done').length;
  return { done, total: res.issues.length, pct: res.issues.length ? Math.round((done / res.issues.length) * 100) : null };
}

/**
 * Sprint progress from Jira. `sprintPacingPct` covers the open sprint only. `sprintDonePct` uses
 * the best issues there are (closed sprints, the open one, then all) and its note says which.
 */
async function readSprintProgress() {
  const failed = (note) => ({ sprintPacingPct: null, note, sprintDonePct: null, sprintDoneNote: note });
  const read = async () => {
    if (!(await jiraClient.isReadable())) return failed('Jira is not connected.');
    const [open, closed, all] = await Promise.all(['sprint in openSprints()', 'sprint in closedSprints()', 'created is not EMPTY'].map(countDone));
    const pacing = {
      sprintPacingPct: open?.pct ?? null,
      note: !open ? 'Jira did not return every issue of the open sprint.' : open.total === 0 ? 'No issues in an open Jira sprint.' : null,
    };
    const used = (c, text) => ({ ...pacing, sprintDonePct: c.pct, sprintDoneNote: `${c.done} of ${c.total} ${text}` });
    if (closed?.total) return used(closed, 'issues from closed sprints are done.');
    if (open?.total) return used(open, 'issues in the open sprint are done. Complete the sprint in Jira for a final figure.');
    if (closed && open && all?.total) return used(all, 'Jira issues are done. These are all issues, not a sprint: start a sprint in Jira to measure this.');
    return { ...pacing, sprintDonePct: null, sprintDoneNote: closed && open && all ? 'No issues in Jira.' : 'Too many Jira issues to count.' };
  };
  try {
    return await withDeadline('Reading Jira sprints', read());
  } catch (err) {
    recordHandledError('temporal.activities.readSprintProgress', err);
    return failed('Jira sprints could not be read.');
  }
}

/**
 * Audit Activity 3: Harvest Sprint Velocity & OKR Pacing
 */
export async function harvestSprintAndOkrActivity(params = {}) {
  try {
    // ADR-010: sprint analytics and OKRs are no longer stored as PostgreSQL snapshots. Pacing is read
    // live from Jira; points, WIP and OKRs are null (shown as n/a) until they are read live too.
    const totalPoints = null;
    const completedPoints = null;
    const wipViolations = null;
    const { sprintPacingPct, note, sprintDonePct, sprintDoneNote } = await readSprintProgress();
    const okrsList = [];
    const atRiskOkrs = [];

    return {
      source: 'sprint_and_okr',
      // OKRs: true would let the audit close open OKR findings that it did not check.
      measured: false,
      totalPoints,
      completedPoints,
      sprintPacingPct,
      note,
      sprintDonePct,
      sprintDoneNote,
      wipViolations,
      totalOkrs: null,
      onTrackOkrs: okrsList.length ? okrsList.length - atRiskOkrs.length : null,
      atRiskOkrs,
    };
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'harvestSprintAndOkrActivity', err }, 'Sprint/OKR harvest failed');
    return {
      source: 'sprint_and_okr',
      measured: false,
      error: 'SPRINT_HARVEST_FAILED',
      totalPoints: null,
      completedPoints: null,
      sprintPacingPct: null,
      wipViolations: null,
      totalOkrs: null,
      onTrackOkrs: null,
      atRiskOkrs: [],
    };
  }
}

/**
 * Audit Activity 4: Harvest SOP & Architectural Governance Compliance
 */
export async function harvestSopAndGovernanceActivity(params = {}) {
  try {
    // Only rules that can be checked from harvested data are scored. The rest are reported as
    // NOT_CHECKED instead of being marked PASS without evidence.
    const stalled = Number.isFinite(Number(params.stalledPrsCount)) ? Number(params.stalledPrsCount) : null;
    const checks = [
      {
        id: 'BASELINE-REVIEW-SLA',
        title: 'PR review turnaround SLA (<24h)',
        status: stalled === null ? 'NOT_CHECKED' : stalled > 0 ? 'WARN' : 'PASS',
        details: stalled === null ? 'No pull request data harvested' : stalled > 0 ? `${stalled} stalled PR(s) exceeding the 24h SLA` : 'All open PRs within the review SLA',
      },
      { id: 'BASELINE-DB-ISOLATION', title: 'Database per-service isolation', status: 'NOT_CHECKED', details: 'Not automatically verifiable from harvested data' },
      { id: 'BASELINE-SECURITY', title: 'Secret masking policy', status: 'NOT_CHECKED', details: 'Not automatically verifiable from harvested data' },
      { id: 'BASELINE-OBSERVABILITY', title: 'Non-blocking telemetry', status: 'NOT_CHECKED', details: 'Not automatically verifiable from harvested data' },
    ];

    const scored = checks.filter((c) => c.status !== 'NOT_CHECKED');
    const passCount = scored.filter((c) => c.status === 'PASS').length;
    const complianceScore = scored.length > 0 ? Math.round((passCount / scored.length) * 100) : null;

    return {
      source: 'sop_and_governance',
      complianceScore,
      checks,
      activeViolations: checks.filter((c) => c.status === 'WARN' || c.status === 'FAIL'),
    };
  } catch (err) {
    return {
      source: 'sop_and_governance',
      complianceScore: null,
      checks: [],
      activeViolations: [],
      error: err.message,
    };
  }
}

/**
 * Id prefixes of earlier findings this audit may close when it no longer finds them: only those
 * whose source was read live, and completely, this run.
 */
export function closablePrefixes(harvestResults = {}) {
  const prefixes = [];
  if (harvestResults.delivery?.measured === true && harvestResults.delivery.openPrsComplete !== false) prefixes.push('act_pr_');
  if (harvestResults.delivery?.jiraMeasured === true && harvestResults.delivery.jiraComplete === true) prefixes.push('act_jira_');
  if (harvestResults.people?.measured === true) prefixes.push('act_1on1_');
  if (harvestResults.sprintOkr?.measured === true) prefixes.push('act_okr_');
  return prefixes;
}

/**
 * Audit Activity 5: Synthesize health score, deduplicate & persist action items into PostgreSQL
 */
export async function synthesizeAuditAndActionItemsActivity(params = {}) {
  const { triggeredBy = 'CRON_4H', harvestResults = {} } = params;
  const delivery = harvestResults.delivery || {};
  const people = harvestResults.people || {};
  const sprintOkr = harvestResults.sprintOkr || {};
  let sop = harvestResults.sop || {};
  // The SOP harvest runs in parallel with delivery, so it cannot see the PR figures. Check it here.
  if ((sop.complianceScore ?? null) === null && delivery.measured === true && Number.isFinite(delivery.stalledPrsCount)) {
    sop = await harvestSopAndGovernanceActivity({ stalledPrsCount: delivery.stalledPrsCount });
  }

  const actionItems = [];
  let score = 100;
  // Points each finding cost, so a dismissed or snoozed one gives back exactly that.
  const penalties = new Map();

  // 1. Delivery & PR Bottlenecks -> Actions (Deduplicated with Deterministic ID)
  if (Array.isArray(delivery.openPrs)) {
    for (const pr of delivery.openPrs) {
      if (pr.isStalled || pr.waitHours > 24.0) {
        const penalty = pr.waitHours > 36.0 ? 10 : 5;
        score -= penalty;
        const rawPrId = String(pr.number || pr.id || 'unknown').replace(/^#/, '').trim();
        const prCleanId = rawPrId.replace(/[^a-zA-Z0-9_-]/g, '_');
        penalties.set(`act_pr_${prCleanId}`, penalty);
        const blockers = pr.blockers || [];
        const why = blockers.map((b) => b.text).join(' and ');
        actionItems.push({
          id: `act_pr_${prCleanId}`,
          title: `Stalled PR #${prCleanId}: ${pr.title || 'Untitled PR'}`.trim(),
          description: [`PR has been open for ${pr.waitHours} hours (target is under 24 hours).`, why && `It ${why}.`].filter(Boolean).join(' '),
          category: 'DELIVERY',
          severity: pr.waitHours > 36.0 ? 'CRITICAL' : 'WARNING',
          suggestedAction: blockers.length ? blockers.map((b) => b.action).join(' ') : `Open the PR and check what blocks it: conflicts, failing checks or a missing review.`,
          assigneeName: pr.author || 'unassigned',
          externalReference: { source: 'github', id: `#${prCleanId}`, url: pr.url || null },
        });
      }
    }
  }

  // 2. Blocked Jira Tickets -> Actions (Deduplicated with Deterministic ID)
  if (Array.isArray(delivery.blockedTickets)) {
    for (const t of delivery.blockedTickets) {
      if (!t.key) continue;
      score -= 5;
      const keyClean = String(t.key).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      actionItems.push({
        id: `act_jira_${keyClean}`,
        title: `Blocked Jira Ticket ${t.key}: ${t.summary || 'Blocked Issue'}`,
        description: t.reasons?.length ? t.reasons.join(' ') : Number.isFinite(Number(t.daysBlocked)) ? `Ticket has been blocked for ${t.daysBlocked} days.` : 'Ticket is blocked (blocked duration unknown).',
        category: 'DELIVERY',
        severity: 'WARNING',
        suggestedAction: `Triage impediment in daily standup and review dependency chain.`,
        assigneeName: t.assignee || 'unassigned',
        externalReference: { source: 'jira', id: t.key, ...(t.url ? { url: t.url } : {}) },
      });
    }
  }
  for (const t of delivery.lateTickets || []) {
    score -= 5;
    const overdue = t.kind === 'OVERDUE';
    actionItems.push({
      id: `act_jira_${t.key.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      title: `${overdue ? 'Overdue Jira Ticket' : 'High-Priority Ticket Not Started'} ${t.key}: ${t.summary}`,
      description: t.reasons.join(' '),
      category: 'DELIVERY',
      severity: 'WARNING',
      suggestedAction: overdue ? 'Finish it, agree a new due date, or drop it.' : 'Start it, or lower its priority.',
      assigneeName: t.assignee || 'unassigned',
      externalReference: { source: 'jira', id: t.key, ...(t.url ? { url: t.url } : {}) },
    });
  }

  // 3. Overdue 1-on-1s -> Actions (Deduplicated with Deterministic ID)
  if (Array.isArray(people.overdue1on1s)) {
    for (const o of people.overdue1on1s) {
      score -= 5;
      const rawMember = (o.memberId ? o.memberId.replace(/^mem_/, '') : o.email ? o.email.split('@')[0] : o.name || 'member')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '_');
      actionItems.push({
        id: `act_1on1_${rawMember}`,
        title: `Overdue 1-on-1 Sync: ${o.name || 'Team Member'}`,
        description: `Last 1-on-1 was ${o.daysSinceLast1on1} days ago (recommended cadence is <=14 days).`,
        category: 'PEOPLE',
        severity: Number(o.daysSinceLast1on1) > 20 ? 'CRITICAL' : 'WARNING',
        suggestedAction: `Schedule 30-minute 1-on-1 check-in via Google Calendar.`,
        assigneeName: o.name || 'Team Member',
        assigneeEmail: o.email || null,
        externalReference: { source: 'gcal', type: '1on1_meeting' },
      });
    }
  }

  // 4. At-Risk OKRs -> Actions (Deduplicated with Deterministic ID)
  if (Array.isArray(sprintOkr.atRiskOkrs)) {
    for (const okr of sprintOkr.atRiskOkrs) {
      score -= 5;
      const rawOkr = (okr.keyResult || okr.objective || okr.id || 'okr')
        .toString()
        .toLowerCase()
        .replace(/^kr\d*[:\s_-]*/i, '')
        .trim()
        .slice(0, 30)
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
      actionItems.push({
        id: `act_okr_${rawOkr || okr.id || 'target'}`,
        title: `At-Risk Key Result: ${okr.keyResult || okr.objective || 'OKR Target'}`,
        description: `Objective '${okr.objective || 'Quarterly OKR'}' is pacing behind quarterly target.`,
        category: 'OKR_VELOCITY',
        severity: 'WARNING',
        suggestedAction: `Review sprint deliverables alignment with team in next sprint planning.`,
        externalReference: { source: 'notion', type: 'okr' },
      });
    }
  }

  // Items the owner dismissed (with a reason) or snoozed do not count against the score.
  // Give back what each suppressed finding cost (5 points unless recorded otherwise).
  const existing = databaseService.getActionItemsByIds
    ? await databaseService.getActionItemsByIds(actionItems.map((i) => i.id)).catch(swallow('temporal.activities.suppressedActionItems', []))
    : [];
  const suppressedIds = new Set(existing.filter((i) => isSuppressed(i)).map((i) => i.id));
  for (const id of suppressedIds) score += penalties.get(id) ?? 5;

  // A score needs at least one area that was actually measured. With none, there is no score:
  // starting at 100 and finding nothing to subtract would report a perfect team from no data.
  const anyMeasured = delivery.measured === true || delivery.jiraMeasured === true || people.measured === true || sprintOkr.measured === true;
  // Clamp health score between 20 and 100
  const finalHealthScore = anyMeasured ? Math.max(20, Math.min(100, score)) : null;

  // Build Markdown executive summary
  const shown = (v, suffix = '') => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? 'n/a' : `${v}${suffix}`);
  const summaryMarkdown = [
    `### Autonomous EM Health Audit Summary`,
    finalHealthScore === null
      ? `- **Overall Health Score:** Not enough data to score (no delivery, people or sprint data was read).`
      : `- **Overall Health Score:** \`${finalHealthScore}/100\``,
    `- **DORA Metrics Tier:** \`${delivery.doraSummary?.tier || 'n/a'}\` (Deploy: ${shown(delivery.doraSummary?.deploymentFrequency, '/wk')}, Lead time: ${shown(delivery.doraSummary?.leadTimeHours, 'h')}, MTTR: ${shown(delivery.doraSummary?.mttrHours, 'h')})`,
    `- **Active Sprint Velocity:** \`${shown(sprintOkr.completedPoints)}/${shown(sprintOkr.totalPoints)} SP\` (${shown(sprintOkr.sprintPacingPct, '%')})`,
    `- **SOP Compliance Score:** \`${sop.complianceScore === null || sop.complianceScore === undefined ? "not checked" : `${sop.complianceScore}%`}\``,
    `- **Pending Action Items:** \`${actionItems.length}\` items require engineering manager review.`,
    ...(suppressedIds.size ? [`- **Set aside by you:** \`${suppressedIds.size}\` dismissed or snoozed item(s) are not counted in the score.`] : []),
  ].join('\n');

  // Persist the audit run and its action items in one transaction.
  const { auditRun, actionItems: persistedActions, closedIds = [] } = await databaseService.recordAuditRun({
    triggeredBy,
    status: 'COMPLETED',
    healthScore: finalHealthScore,
    summaryMarkdown,
    doraSummary: delivery.doraSummary || {},
    deliverySummary: {
      openPrsCount: delivery.openPrsCount ?? null,
      stalledPrsCount: delivery.stalledPrsCount ?? null,
      avgPrReviewWaitHours: delivery.avgPrReviewWaitHours ?? null,
    },
    peopleSummary: {
      cadenceHealth: people.cadenceHealth ?? null,
      overdue1on1sCount: people.overdue1on1sCount ?? null,
      note: people.note ?? null,
      totalTeamMembers: people.totalTeamMembers ?? null,
    },
    sprintOkrSummary: {
      sprintPacingPct: sprintOkr.sprintPacingPct ?? null,
      note: sprintOkr.note ?? null,
      sprintDonePct: sprintOkr.sprintDonePct ?? null,
      sprintDoneNote: sprintOkr.sprintDoneNote ?? null,
      completedPoints: sprintOkr.completedPoints ?? null,
      totalPoints: sprintOkr.totalPoints ?? null,
      wipViolations: sprintOkr.wipViolations ?? null,
    },
    sopSummary: {
      complianceScore: sop.complianceScore ?? null,
      activeViolationsCount: sop.activeViolations?.length || 0,
    },
    slackStatus: { status: 'PENDING' },
  }, actionItems, { closeUnfoundPrefixes: closablePrefixes(harvestResults) });

  await saveAuditMetrics(auditRun);
  info({ module: 'temporalActivities', action: 'synthesizeAuditAndActionItemsActivity', auditId: auditRun.id, healthScore: finalHealthScore, actionsCount: persistedActions.length, closedCount: closedIds.length }, 'Successfully synthesized and persisted autonomous audit run');

  return {
    status: 'SUCCESS',
    auditRun,
    actionItems: persistedActions,
    closedIds,
    topActions: persistedActions.slice(0, 5),
  };
}

/**
 * Audit Activity 6: Multi-Channel Slack Notification Dispatcher
 */
export async function dispatchSlackAuditNotificationActivity(params = {}) {
  const { auditRun = {}, topActions = [], mode = 'consolidated', channel = null, notifySlack = false } = params;
  // Scheduled audits only post to Slack when the owner opted in (AUDIT_SLACK_AUTO_POST=true);
  // an owner-triggered run can ask for it explicitly with notifySlack.
  const autoPost = String(process.env.AUDIT_SLACK_AUTO_POST || 'false').toLowerCase() === 'true';
  if (!autoPost && !notifySlack) {
    info({ module: 'temporalActivities', action: 'dispatchSlackAuditSkipped', auditId: auditRun.id }, 'Audit Slack post skipped (AUDIT_SLACK_AUTO_POST is off)');
    return { status: 'SKIPPED', reason: 'AUDIT_SLACK_AUTO_POST is off; nothing was posted.' };
  }
  try {
    const { sendAuditOverviewMessage, sendAuditSubsectionThread } = await import('../mcp/slack.js');
    const overviewRes = await sendAuditOverviewMessage({
      auditRun,
      topActions,
      channel,
    });

    let threadResults = [];
    if (mode === 'threaded_subsections' && overviewRes?.ts) {
      threadResults = await sendAuditSubsectionThread({
        threadTs: overviewRes.ts,
        auditRun,
        channel: overviewRes.targetChannel || channel,
      });
    }

    await databaseService.updateAuditRun(auditRun.id, {
      slackStatus: {
        mode,
        overview: overviewRes,
        threadsCount: threadResults.length,
        dispatchedAt: new Date().toISOString(),
      },
    }).catch(swallow('temporal.activities.dispatchSlackAuditNotificationActivity', null));

    return {
      status: 'SUCCESS',
      overview: overviewRes,
      threadResults,
    };
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'dispatchSlackAuditNotificationActivity', err }, 'Slack audit dispatch warning');
    return {
      status: 'ERROR',
      error: err.message,
    };
  }
}

/**
 * Activity: Invalidate multi-tier caches (L1 exact, L2 semantic, Tier 2 MCP tool cache)
 */
export async function invalidateCacheActivity(params = {}) {
  const { type = 'all', domain, filename } = params;
  try {
    const { cacheInvalidator } = await import('../cache/cacheInvalidator.js');
    if (type === 'document' && filename) {
      const res = await cacheInvalidator.invalidateDocument(filename);
      return { status: 'SUCCESS', type: 'document', filename, result: res };
    } else if (type === 'domain' && domain) {
      const res = await cacheInvalidator.invalidateDomain(domain);
      return { status: 'SUCCESS', type: 'domain', domain, result: res };
    } else {
      await cacheInvalidator.invalidateAll();
      return { status: 'SUCCESS', type: 'all' };
    }
  } catch (err) {
    warn({ module: 'temporalActivities', action: 'invalidateCacheActivity', err }, 'Cache invalidation activity error');
    return {
      status: 'ERROR',
      error: err.message,
    };
  }
}


/**
 * Delete chat sessions inactive for longer than the configured TTL, in batches. Runs from the
 * daily `session-cleanup-schedule` (ADR-014). A failed purge is recorded and reported, not thrown.
 * @param {{ db?: object, cfg?: object }} [params] `db` and `cfg` are test seams
 */
export async function purgeInactiveSessionsActivity({ db = databaseService, cfg = getSessionsConfig() || {} } = {}) {
  if (cfg.cleanupEnabled === false) return { purgedSessions: 0, disabled: true };
  const ttlDays = cfg.inactivityTtlDays ?? 7;
  const batchSize = cfg.cleanupBatchSize ?? 500;
  try {
    const result = await db.purgeInactiveSessions(ttlDays, batchSize);
    info({ module: 'temporalActivities', action: 'purgeInactiveSessions', ttlDays, batchSize, purgedSessions: result?.purgedSessions ?? 0 }, 'Session cleanup completed');
    return result;
  } catch (err) {
    recordHandledError('temporal.activities.purgeInactiveSessions', err);
    return { purgedSessions: 0, error: err.message };
  }
}

/** One health check of the backend. A second failed try makes it down, so one lost packet does not. */
export async function checkBackendHealthActivity({ fetchImpl = fetch, retryMs = 2000 } = {}) {
  const url = process.env.HEALTH_CHECK_URL || 'http://localhost:4000/api/v1/health';
  const attempt = async () => {
    try {
      return (await fetchImpl(url, { signal: AbortSignal.timeout(5000) })).ok;
    } catch (err) {
      recordHandledError('temporal.activities.checkBackendHealth', err);
      return false;
    }
  };
  let up = await attempt();
  if (!up) {
    await new Promise((resolve) => { setTimeout(resolve, retryMs); });
    up = await attempt();
  }
  return { up, recorded: await recordHealthCheck(up) };
}
