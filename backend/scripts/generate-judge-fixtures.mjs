/**
 * Generates the answers that the Python LLM-judge tests grade
 * (services/python-ai-service/tests/fixtures/agent_outputs.json).
 *
 * Each answer is produced by the real domain tool on fixed sample data: integrations are off
 * (fetch_fresh_data: false) and the database / roster calls return the fixtures below. So the
 * judge grades what the current agents actually write, and a change to an agent's output shows
 * up as a fixture diff when this script is re-run:
 *
 *   node scripts/generate-judge-fixtures.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(here, '../../services/python-ai-service/tests/fixtures/agent_outputs.json');

const { default: databaseService } = await import('../src/db/postgres.js');
const { default: identityService } = await import('../src/services/identityService.js');
const { default: settingsService } = await import('../src/services/settingsService.js');
const { doraMetricsTool } = await import('../src/agent/doraAgent.js');
const { deliveryBottlenecksTool } = await import('../src/agent/deliveryAgent.js');
const { sprintPlanTool } = await import('../src/agent/sprintAgent.js');
const { sprintRetroTool: retroTool } = await import('../src/agent/retroAgent.js');
const { peopleGrowthTool, COMPETENCY_DIMENSIONS, LEVEL_BENCHMARKS } = await import('../src/agent/peopleAgent.js');
const { sbiFeedbackTool } = await import('../src/agent/sbiAgent.js');
const { default: factMatrix } = await import('../src/services/sessionFactMatrix.js');
const { setToolResultCacheClientForTests } = await import('../src/cache/toolResultCache.js');

// Fixed example links, set after the imports (which load .env), so nothing from the local
// configuration (a real Jira site or repository) ends up in the committed fixtures.
process.env.JIRA_BASE_URL = 'https://acme.atlassian.net';
process.env.GITHUB_REPO = 'acme/payments-service';

// ---- Fixed sample data -------------------------------------------------------------------
const SYNCED_AT = '2026-11-20T09:00:00.000Z';
const members = [
  { id: 'mem_alex', displayName: 'Alex Williams', currentLevel: 'L4_MID', targetLevel: 'L5_SENIOR', track: 'INDIVIDUAL_CONTRIBUTOR', tenureMonths: 18, skills: {} },
  { id: 'mem_priya', displayName: 'Priya Natarajan', currentLevel: 'L5_SENIOR', targetLevel: 'L6_STAFF', track: 'INDIVIDUAL_CONTRIBUTOR', tenureMonths: 30, skills: {} },
  { id: 'mem_sam', displayName: 'Sam Okafor', currentLevel: 'L3_JUNIOR', targetLevel: 'L4_MID', track: 'INDIVIDUAL_CONTRIBUTOR', tenureMonths: 9, skills: {} },
  { id: 'mem_lee', displayName: 'Lee Chen', currentLevel: 'L4_MID', targetLevel: 'L5_SENIOR', track: 'INDIVIDUAL_CONTRIBUTOR', tenureMonths: 22, skills: {} },
];
const sprintAnalytics = [
  {
    sprint_id: 'Sprint 43', completed_points: 41, committed_points: 46, wip_count: 7, wip_limit: 5,
    blocked_tickets: [{ key: 'PHX-212', summary: 'Token refresh fails on Safari', blocked_by: 'PHX-198', assignee: 'alex-dev', days_blocked: 3 }],
    missed_deadline_tickets: [{ key: 'PHX-190', summary: 'Rate limiter rollout', assignee: 'lee-chen', due_date: '2026-11-14', days_overdue: 4 }],
    retro_action_items: [{ title: 'Quarantine flaky DB integration tests', owner: 'alex-dev', status: 'open' }],
    created_at: SYNCED_AT,
  },
  { sprint_id: 'Sprint 42', completed_points: 38, committed_points: 44, created_at: '2026-11-06T09:00:00.000Z' },
  { sprint_id: 'Sprint 41', completed_points: 44, committed_points: 45, created_at: '2026-10-23T09:00:00.000Z' },
];
const doraSnapshots = [
  { team_id: 'platform_team', deployment_frequency: 3.5, lead_time_hours: 19.4, change_failure_rate: 4.2, mttr_hours: 1.6, created_at: SYNCED_AT },
];
const githubIssues = [
  { number: 142, title: 'Add retry budget to payments client', state: 'open', item_type: 'pr', repo: 'acme/payments-service', assignee: 'alex-dev', html_url: 'https://github.com/acme/payments-service/pull/142', synced_at: SYNCED_AT },
  { number: 151, title: 'Migrate session store to Redis 7', state: 'open', item_type: 'pr', repo: 'acme/payments-service', assignee: 'priya-n', html_url: 'https://github.com/acme/payments-service/pull/151', synced_at: SYNCED_AT },
];

// Agents read integrations live; when a live call fails they use the Redis copy of the last live
// result (ADR-010). The cases run with fetch_fresh_data: false, so they take that path: each
// tool/source below answers from a cached live result taken at SYNCED_AT.
const snap = doraSnapshots[0];
const latestSprint = sprintAnalytics[0];
const cachedLive = {
  calculate_dora_metrics: {
    github: {
      team_id: snap.team_id,
      time_window: '30d',
      deployment_frequency_per_week: snap.deployment_frequency,
      lead_time_hours: snap.lead_time_hours,
      change_failure_rate_pct: snap.change_failure_rate,
      mttr_hours: snap.mttr_hours,
      review_wait_time_hours: null,
      ci_build_time_hours: null,
      active_issues: [],
      synced_at: SYNCED_AT,
      data_source: 'github_live_mcp',
    },
  },
  analyze_delivery_bottlenecks: {
    github: {
      open_prs: githubIssues.length,
      avg_pr_review_wait_hours: null,
      stalled_prs_count: 0,
      blocked_prs: githubIssues.map((i) => ({ id: `#${i.number}`, number: i.number, title: i.title, html_url: i.html_url, state: i.state, repo: i.repo, assignee: i.assignee, review_wait_hours: null, is_stalled: false })),
      synced_at: SYNCED_AT,
      data_source: 'github_live_mcp',
    },
    jira: {
      wip_count: latestSprint.wip_count,
      wip_limit: latestSprint.wip_limit,
      blocked_tickets: latestSprint.blocked_tickets,
      missed_deadline_tickets: latestSprint.missed_deadline_tickets,
      synced_at: SYNCED_AT,
      data_source: 'jira_live_mcp',
    },
  },
  calculate_sprint_plan: {
    default: { team_size: members.length, team_members: members.map((m) => m.displayName), historical_velocities: [], synced_at: SYNCED_AT, data_source: 'team_roster' },
  },
  generate_sprint_retro: {
    default: { team_members: members.map((m) => m.displayName), past_retro_items: [], synced_at: SYNCED_AT },
  },
};
// Cached live results that only one case has (set per case from its `cachedLive` field).
let caseCachedLive = {};
setToolResultCacheClientForTests({
  get: async (key) => {
    const [, toolName, source] = key.split(':');
    const data = caseCachedLive[toolName]?.[source] ?? cachedLive[toolName]?.[source];
    return data ? JSON.stringify({ cachedAt: SYNCED_AT, data }) : null;
  },
  set: async () => 'OK',
});

Object.assign(databaseService, {
  getTeamMembers: async () => members,
  getSbiRecords: async () => [],
  saveSbiRecord: async (r) => ({ id: 'sbi_fixture', ...r }),
});
const byText = (q) => members.find((m) => q && new RegExp(m.displayName.split(' ')[0], 'i').test(q)) || null;
Object.assign(identityService, {
  getTeamMembers: async () => members,
  resolveMember: async (q) => byText(q),
  resolveMemberFromText: async (q) => byText(q),
  getToolUsernameForMember: () => null,
});
const realSettings = settingsService.getCachedSettings?.bind(settingsService);
settingsService.getCachedSettings = () => ({ ...(realSettings?.() || {}), mcp: { github: { owner: 'acme', repo: 'payments-service' }, jira: { url: 'https://acme.atlassian.net' } } });

// ---- Cases (id → question + the tool call the capability pipeline would make) ------------
const alexRatings = Object.fromEntries(COMPETENCY_DIMENSIONS.map((d) => [d.key, LEVEL_BENCHMARKS.L5_SENIOR[d.key]]));
alexRatings.ARCH = LEVEL_BENCHMARKS.L5_SENIOR.ARCH - 1.2;
alexRatings.MENTOR = LEVEL_BENCHMARKS.L5_SENIOR.MENTOR - 1.2;

const cases = [
  {
    id: 'dora_scorecard',
    input: 'What are our DORA metrics for the platform team over the last 30 days?',
    tool: doraMetricsTool,
    args: { team_id: 'platform_team', time_window: '30d' },
  },
  {
    id: 'delivery_bottlenecks',
    input: 'Analyze delivery bottlenecks and stalled PRs for the active sprint.',
    tool: deliveryBottlenecksTool,
    args: { mode: 'ANALYZE', sprint_id: 'Sprint 43' },
  },
  {
    id: 'sprint_capacity',
    input: 'Plan Sprint 44 capacity for the team, allocating 20% to tech debt.',
    tool: sprintPlanTool,
    args: { sprint_name: 'Sprint 44', custom_tech_debt_percentage: 20 },
  },
  {
    // Same plan with completed-sprint velocity read from Jira closed sprints (jira_velocity source).
    id: 'sprint_capacity_with_velocity',
    input: 'Plan Sprint 44 capacity for the team from our recent velocity, allocating 20% to tech debt.',
    tool: sprintPlanTool,
    args: { sprint_name: 'Sprint 44', custom_tech_debt_percentage: 20 },
    cachedLive: {
      calculate_sprint_plan: {
        jira_velocity: {
          board: { id: 7, name: 'PHX board' },
          historical_velocities: sprintAnalytics.map((s) => s.completed_points),
          completed_sprints: sprintAnalytics.map((s, i) => ({ id: 43 - i, name: s.sprint_id, complete_date: s.created_at, completed_points: s.completed_points })),
          data_source: 'jira_agile',
          data_availability: 'ok',
          synced_at: SYNCED_AT,
        },
      },
    },
  },
  {
    id: 'retro_synthesis',
    input: 'Generate the Sprint 43 retrospective from these notes, focusing on CI flakiness.',
    tool: retroTool,
    args: {
      sprint_name: 'Sprint 43',
      retro_notes: [
        'Went well: zero-downtime session store migration shipped on schedule.',
        'Went well: pairing on the payments retry budget cut review time.',
        'Friction: flaky DB integration tests in CI forced about 15 PR re-runs.',
        'Friction: PHX-212 sat blocked for 3 days waiting on PHX-198.',
        'Idea: quarantine the flaky tests and add a CI retry budget.',
      ].join('\n'),
    },
  },
  {
    id: 'people_promotion_readiness',
    input: 'Evaluate Alex for promotion from L4 Mid to L5 Senior on the IC track.',
    tool: peopleGrowthTool,
    args: { engineer_id: 'Alex', skill_ratings: alexRatings, weekly_workload_hours: 42, weekly_meeting_hours: 11 },
  },
  {
    id: 'sbi_debiasing',
    input: 'Format feedback for Alex: he was lazy in standup and careless when merging PR #142, which caused a 35-minute checkout outage.',
    tool: sbiFeedbackTool,
    // fetch_fresh_data stays on with only the local 'default' source: that is the path that reads the notes.
    args: {
      sources: ['default'],
      fetch_fresh_data: true,
      engineer_id: 'Alex',
      raw_draft: 'He was lazy in standup and careless when merging PR #142, which caused a 35-minute checkout outage.',
      feedback_type: 'CONSTRUCTIVE_COACHING',
    },
  },
  {
    id: 'sbi_from_notes',
    input: 'Draft SBI feedback for Alex: During the Sprint 43 release, Alex merged PR #142 without the second reviewer sign-off, which caused a 35-minute checkout outage.',
    tool: sbiFeedbackTool,
    args: {
      sources: ['default'],
      fetch_fresh_data: true,
      engineer_id: 'Alex',
      raw_draft: 'Draft SBI feedback for Alex: During the Sprint 43 release, Alex merged PR #142 without the second reviewer sign-off, which caused a 35-minute checkout outage.',
      feedback_type: 'CONSTRUCTIVE_COACHING',
    },
  },
];

const fixtures = {};
for (const c of cases) {
  // Re-pinned per call: the settings service copies saved settings into the environment when it loads.
  process.env.JIRA_BASE_URL = 'https://acme.atlassian.net';
  process.env.GITHUB_REPO = 'acme/payments-service';
  caseCachedLive = c.cachedLive || {};
  const res = await c.tool.invoke({ fetch_fresh_data: false, ...c.args });
  const summary = res?.data?.summary;
  if (res?.status !== 'SUCCESS' || !summary) {
    throw new Error(`${c.id}: ${c.tool.name} returned ${res?.status} without a summary: ${res?.error || JSON.stringify(res?.data)?.slice(0, 300)}`);
  }
  fixtures[c.id] = { input: c.input, tool: c.tool.name, actual_output: summary };
  console.log(`${c.id}: ${c.tool.name} → ${summary.length} chars`);
}

// The thread-state memory block the chat path saves after the DORA turn above. It is built from
// the turn's routing decision, not from the answer text, so it carries no figures (ADR-010).
const doraCase = cases.find((c) => c.id === 'dora_scorecard');
const state = factMatrix.buildStateDelta({ query: doraCase.input, decision: { routingPlan: { domains: ['dora'] } } });
fixtures.dora_scorecard.session_fact_matrix = factMatrix.formatMatrixAsSystemPrompt(state);

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(fixtures, null, 2)}\n`);
console.log(`Wrote ${Object.keys(fixtures).length} fixtures to ${outFile}`);
process.exit(0);
