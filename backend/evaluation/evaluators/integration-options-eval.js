/**
 * Checks that the local chat model picks the right search options for each integration agent
 * (src/agent/integrationOptions.js). Nothing is searched: only the tool call is compared.
 *
 *   node evaluation/evaluators/integration-options-eval.js [integration]
 *
 * An option the model gets wrong here should be fixed or removed, not shipped.
 */
import { fileURLToPath } from 'node:url';
import { createIntegrationReadTool, INTEGRATION_READ_TOOLS } from '../../src/agent/integrationAgents.js';
import { fitToQuestion } from '../../src/agent/integrationOptions.js';
import { integrationAgentPrompt } from '../../src/agent/prompts.js';
import { getChatModel } from '../../src/llm/index.js';
import { getJiraTools } from '../../src/mcp/jira.js';
import { getGithubTools } from '../../src/mcp/github.js';
import { getNotionTools } from '../../src/mcp/notion.js';
import { getGoogleTools } from '../../src/mcp/google.js';
import { getSlackTools } from '../../src/mcp/slack.js';
import { applyLangfuseOptIn } from '../langfuseOptIn.js';

/** [integration, question, expected options]. A value may be a list of accepted values. */
export const CASES = [
  ['github', 'List open issues', { type: 'issue', state: 'open' }],
  ['github', 'Show open pull requests', { type: 'pull_request', state: 'open' }],
  ['github', 'Which PRs were merged in the last 7 days?', { type: 'pull_request', state: 'merged', within_days: 7 }],
  ['github', 'Show closed issues labelled bug', { type: 'issue', state: 'closed', label: 'bug' }],
  ['github', 'Which pull requests by Priya are waiting for review?', { type: 'pull_request', state: ['open', undefined], review: 'required', person: 'Priya' }],
  ['github', 'Which GitHub pull requests are waiting for my review?', { type: ['pull_request', undefined], state: ['open', undefined], reviewer: ['me', 'my'], review: ['required', undefined], person: ['me', undefined] }],
  ['github', 'What did I merge this month?', { type: ['pull_request', undefined], state: 'merged', person: ['me', 'I'], within_days: [30, 31] }],
  ['github', 'Show my open pull requests', { type: 'pull_request', state: 'open', person: ['me', 'my'] }],
  ['github', 'Which issues am I assigned to?', { type: 'issue', state: ['open', undefined], person: ['me', 'I'] }],
  ['github', 'How often did we deploy in the last 90 days?', { type: ['release', 'deployment'], within_days: 90 }],
  ['github', 'Are there any open issues about login?', { type: 'issue', state: 'open', text: /login/i }],
  ['github', 'Which pull requests need changes?', { type: 'pull_request', state: ['open', undefined], review: 'changes_requested' }],
  ['github', 'Show our releases from the last 30 days', { type: ['release', 'deployment'], within_days: 30 }],
  ['github', 'Read issue 42', { issue_number: 42 }],
  ['jira', 'Show my open tickets', { status: 'open', person: ['me', 'my'] }],
  ['jira', 'Show my open Jira tickets that are due this week', { status: 'open', person: ['me', 'my'], due_within_days: [5, 6, 7] }],
  ['jira', 'Which tickets are blocked?', { status: 'blocked' }],
  ['jira', 'What bugs were finished in the last 14 days?', { status: 'done', issue_type: 'Bug', within_days: 14 }],
  ['jira', 'What is Alex working on right now?', { status: 'in_progress', person: 'Alex' }],
  ['jira', 'List overdue tickets', { status: ['open', undefined], overdue: true }],
  ['jira', 'High priority tickets in the current sprint', { priority: 'High', current_sprint: true }],
  ['jira', 'How is the current sprint going?', { sprint_id: /active|current/i, current_sprint: [true, undefined] }],
  ['jira', 'How many points are done in this sprint?', { sprint_id: /active|current|this/i, current_sprint: [true, undefined] }],
  ['jira', 'When does Sprint 2 end?', { sprint_id: /^(?:sprint )?2$/i }],
  ['jira', 'Show the tickets in the current sprint', { current_sprint: true }],
  ['jira', 'List all open tasks', { status: 'open' }],
  ['jira', 'List open tickets of type Task', { status: 'open', issue_type: 'Task' }],
  ['jira', 'Which epics are still open?', { status: 'open', issue_type: 'Epic' }],
  ['jira', 'What did Sam complete this week?', { status: 'done', person: 'Sam', within_days: [5, 7] }],
  ['jira', 'Which open tickets are unassigned?', { status: 'open', person: /nobody|unassigned|no one/i }],
  ['jira', 'Find tickets about payment retries', { text: /payment retries/i }],
  ['jira', 'Tell me about SCRUM-28', { issue_key: 'SCRUM-28' }],
  ['notion', 'Find our onboarding checklist in Notion', { text: /onboarding/i }],
  ['notion', 'Which Notion pages were edited in the last 7 days?', { kind: ['page', undefined], within_days: 7 }],
  ['notion', 'Find the OKR database in Notion', { text: /okr/i }],
  ['notion', 'Do we have a page about incident response?', { text: /incident response/i }],
  ['notion', 'Search Notion for release notes', { text: /release notes/i }],
  ['notion', 'List all issues', { tasks: true }],
  ['notion', 'Show every open task we have', { tasks: true }],
  ['notion', 'Find the TODO page in Notion', { text: /todo/i, tasks: [undefined, false] }],
  ['notion', 'Find the sprint tasks document in Notion', { text: /sprint/i, tasks: [undefined, false] }],
  ['notion', 'What are my open todos in Notion?', { tasks: true, person: ['me', 'my'] }],
  ['notion', 'Which Notion tasks are overdue?', { tasks: [true, undefined], overdue: true }],
  ['notion', 'Which Notion tasks are assigned to Priya?', { tasks: [true, undefined], person: 'Priya' }],
  ['notion', 'Show my Notion tasks that are due this week', { tasks: [true, undefined], due_within_days: [5, 6, 7], person: ['me', 'my'] }],
  ['notion', 'Which pages did Priya write about onboarding?', { text: /onboarding/i, person: ['Priya', undefined], tasks: [undefined, false] }],
  ['notion', 'List the high priority tasks in Notion', { tasks: [true, undefined], priority: 'High' }],
  ['notion', 'Which Notion tasks have nobody assigned?', { tasks: [true, undefined], person: /nobody|unassigned|no one/i }],
  ['calendar', 'What meetings do I have today?', { period: 'today', person: ['me', 'I', undefined] }],
  ['calendar', 'What is on my calendar next week?', { period: 'next_week', person: ['me', 'my', undefined] }],
  ['calendar', "What is on Alex's calendar tomorrow?", { period: 'tomorrow', person: 'Alex' }],
  ['calendar', 'Who did I meet last week?', { period: 'last_week', person: ['me', 'I', undefined] }],
  ['calendar', 'Is Priya busy this week?', { period: 'this_week', person: 'Priya' }],
  ['calendar', 'List my upcoming meetings', { period: ['next_7_days', undefined], person: ['me', 'my', undefined] }],
  ['slack', 'Search Slack for the checkout outage', { text: /checkout outage/i }],
  ['slack', 'What was posted in #incidents in the last 2 days?', { channel: ['incidents', '#incidents'], within_days: 2 }],
  ['slack', 'Find messages about the retro in #engineering', { channel: ['engineering', '#engineering'], text: /retro/i }],
  ['slack', 'List Slack channels', {}],
];

const matches = (got, want) => (Array.isArray(want) ? want.some((w) => matches(got, w))
  : want instanceof RegExp ? want.test(String(got || '')) : got === want);

/** Fields where the call differs from what was expected, including fields nobody asked for. */
export function differences(got, expected) {
  return [...new Set([...Object.keys(got), ...Object.keys(expected)])]
    .filter((k) => !matches(got[k], expected[k]))
    .map((k) => `${k}: got ${JSON.stringify(got[k])}`);
}

async function main(only) {
  const loaded = { jira: await getJiraTools(), github: await getGithubTools(), notion: await getNotionTools(), calendar: await getGoogleTools(), slack: await getSlackTools() };
  const llm = getChatModel();
  const cases = CASES.filter(([integration]) => !only || integration === only);
  let passed = 0;
  for (const [integration, question, expected] of cases) {
    const tool = createIntegrationReadTool(integration, loaded[integration]);
    const system = integrationAgentPrompt(INTEGRATION_READ_TOOLS[integration].label, tool.name);
    const res = await llm.bindTools([tool]).invoke([{ role: 'system', content: system }, { role: 'user', content: question }]);
    const picked = Object.fromEntries(Object.entries(res.tool_calls?.[0]?.args || {}).filter(([, v]) => v !== '' && v !== null && v !== false));
    const args = 'person' in tool.schema.shape ? fitToQuestion(picked, question, integration) : picked;
    const wrong = res.tool_calls?.length ? differences(args, expected) : ['no tool call'];
    if (wrong.length === 0) passed += 1;
    process.stdout.write(`${wrong.length ? 'FAIL' : 'ok  '} ${integration.padEnd(8)} ${question} ${JSON.stringify(args)}${wrong.length ? `  <- ${wrong.join('; ')}` : ''}\n`);
  }
  process.stdout.write(`${passed}/${cases.length} correct\n`);
  process.exit(passed === cases.length ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  applyLangfuseOptIn();
  await main(process.argv[2]);
}
