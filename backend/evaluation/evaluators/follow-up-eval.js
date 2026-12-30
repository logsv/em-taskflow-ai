/**
 * Are follow-up questions ("which of those are overdue?") answered from the records of the last answer,
 * all of them, and is a new question still a new question? Uses the local model on fixed records.
 *
 *   node evaluation/evaluators/follow-up-eval.js [follow-up|new|words of a question]
 */
import { fileURLToPath } from 'node:url';
import { createIntegrationReadTool, runWithIntegrationEvidence } from '../../src/agent/integrationAgents.js';
import { initializeIntegrationReader } from '../../src/agent/integrationReader.js';
import { renderWorkItems, workItemsIn } from '../../src/agent/workItems.js';
import { optimizeChatHistory, HISTORY_TOKEN_BUDGET } from '../../src/application/chat/ChatApplicationService.js';
import { getGithubTools } from '../../src/mcp/github.js';
import { getJiraTools } from '../../src/mcp/jira.js';
import { getNotionTools } from '../../src/mcp/notion.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import sessionFactMatrixService from '../../src/services/sessionFactMatrix.js';
import { ACTIVE_WINDOW_MESSAGES } from '../../src/services/threadSummary.js';
import { applyLangfuseOptIn } from '../langfuseOptIn.js';
import { GITHUB_ITEMS, isDueWithin, isFor, isOpen, isOverdue, NOTION_TASKS, recordsProblem, refsIn, TICKETS, useSampleWorkspace } from './sample-workspace.js';

const RECORDS = { jira: TICKETS, github: GITHUB_ITEMS, notion: NOTION_TASKS };
const all = (...tests) => (r) => tests.every((test) => test(r));

/** Questions already answered: the systems read, the search that was made in each and which records it found. */
const FIRST = {
  openTickets: { question: 'Show the open Jira tickets.', reads: { jira: { status: 'open' } }, found: isOpen },
  highBugs: { question: 'List the open high priority bugs in Jira.', reads: { jira: { status: 'open', priority: 'High', issue_type: 'Bug' } }, found: (t) => isOpen(t) && t.priority === 'High' && t.type === 'Bug' },
  blocked: { question: 'Which Jira tickets are blocked?', reads: { jira: { status: 'blocked' } }, found: (t) => t.status === 'Blocked' },
  priyas: { question: 'What is Priya working on in Jira?', reads: { jira: { status: 'in_progress', person: 'Priya' } }, found: (t) => t.category === 'indeterminate' && isFor('Priya Sharma')(t) },
  openPrs: { question: 'List the open GitHub pull requests.', reads: { github: { type: 'pull_request', state: 'open' } }, found: (x) => x.isPr && isOpen(x) },
  priyaPrs: { question: "Show Priya's open pull requests.", reads: { github: { type: 'pull_request', state: 'open', person: 'Priya' } }, found: (x) => x.isPr && isOpen(x) && isFor('Priya Sharma')(x) },
  tasks: { question: 'What are the open tasks in Notion?', reads: { notion: { tasks: true } }, found: () => true },
  everything: { question: 'List all issues', reads: { jira: { status: 'open' }, github: { type: 'issue', state: 'open' }, notion: { tasks: true } }, found: (r) => isOpen(r) && !r.isPr },
};

const overdue = isOverdue;
const high = (r) => r.priority === 'High';
const bug = (r) => r.type === 'Bug';
const priya = isFor('Priya Sharma');
const mine = isFor('Sam Rao');

/** [last answer, question, which of those records answer it, the systems read when not all]. */
const FOLLOW_UPS = [
  ['openTickets', 'Which of those are overdue?', overdue],
  ['openTickets', 'Only the high priority ones', high],
  ['openTickets', 'How many of them are bugs?', bug],
  ['openTickets', "Which ones are Priya's?", priya],
  ['openTickets', 'And which of these are due this week?', isDueWithin(7)],
  ['openTickets', 'which are blocked?', (t) => t.status === 'Blocked'],
  ['highBugs', 'Which of those are overdue?', overdue],
  ['highBugs', 'Which of them are mine?', mine],
  ['highBugs', 'Are any of these blocked?', (t) => t.status === 'Blocked'],
  ['highBugs', 'just the ones in the current sprint', (t) => t.sprint],
  ['blocked', 'Which of those are high priority?', high],
  ['blocked', 'How many of them belong to Alex?', isFor('Alex Kumar')],
  ['blocked', 'and the overdue ones?', overdue],
  ['blocked', 'Which of these are assigned to nobody?', (t) => !t.who],
  ['priyas', 'Which of those are overdue?', overdue],
  ['priyas', 'Any bugs among them?', bug],
  ['openPrs', 'Which of them are waiting for my review?', (x) => x.reviewer === mineAccount],
  ['openPrs', 'Which of those did Priya open?', priya],
  ['openPrs', 'Which ones need changes?', (x) => x.review === 'changes_requested'],
  ['priyaPrs', 'Which of those are approved?', (x) => x.review === 'approved'],
  ['priyaPrs', 'Which of them have the backend label?', (x) => x.label === 'backend'],
  ['tasks', 'Which ones are due this week?', isDueWithin(7)],
  ['tasks', 'Which of those are overdue?', overdue],
  ['tasks', "Which of these are Alex's?", isFor('Alex Kumar')],
  ['everything', 'Which of those are overdue?', overdue, ['jira', 'notion']], // GitHub has no due dates
  ['everything', 'How many of them are assigned to Alex?', isFor('Alex Kumar')],
  ['openTickets', 'show me the unassigned ones', (t) => !t.who],
  ['openTickets', 'how many are low priority?', (t) => t.priority === 'Low'],
  ['highBugs', 'group them by status', () => true],
  ['blocked', 'anything overdue?', overdue],
  ['priyas', 'what about the high priority ones?', high],
  ['openPrs', "give me Alex's", isFor('Alex Kumar')],
  ['tasks', 'which are high priority?', high],
];

/** [last answer, question, systems or domains to use, which records answer it (left out: only the plan is checked)]. */
const NEW_QUESTIONS = [
  ['blocked', 'Show the open Jira tickets.', ['jira'], isOpen],
  ['highBugs', 'Which Jira tickets are blocked?', ['jira'], (t) => t.status === 'Blocked'],
  ['highBugs', 'What is Alex working on right now in Jira?', ['jira'], all((t) => t.category === 'indeterminate', isFor('Alex Kumar'))],
  ['openTickets', 'List the open GitHub pull requests.', ['github'], (x) => x.isPr && isOpen(x)],
  ['openPrs', 'Which Jira tickets are overdue?', ['jira'], overdue],
  ['priyaPrs', 'Show all open pull requests', ['github'], (x) => x.isPr && isOpen(x)],
  ['openTickets', 'What are my open todos in Notion?', ['notion'], mine],
  ['openTickets', 'What meetings do I have tomorrow?', ['calendar']],
  ['openTickets', 'What are our DORA metrics for the last 30 days?', ['dora']],
  ['blocked', 'Search Slack for the checkout outage', ['slack']],
  ['openPrs', 'How is the current sprint going?', ['jira']],
  ['highBugs', 'What does our code review policy say?', ['sop']],
  ['tasks', 'Draft SBI feedback for Priya about code reviews', ['sbi']],
  ['openTickets', 'Thanks!', []],
  ['openTickets', 'Open ticket ENG-12', ['jira']],
  ['blocked', 'Is Priya busy tomorrow?', ['people']], // planner rule 8d: schedules of engineers
  ['openPrs', 'What did Priya merge this week?', ['github']],
  ['openPrs', 'What did Alex say about them in Slack?', ['slack']],
  ['blocked', 'Do those match our quarterly OKRs?', ['okr']],
  ['tasks', 'What can we learn from the last retrospective?', ['retro']],
  ['openPrs', 'Write a Python function that adds two numbers', []],
];

const mineAccount = GITHUB_ITEMS.find((x) => mine(x)).author;
async function answered(first, tools) {
  const { outputs, focus } = await runWithIntegrationEvidence(async () => {
    for (const [integration, options] of Object.entries(first.reads)) await createIntegrationReadTool(integration, tools[integration]).invoke(options);
  }, first.question);
  const domains = Object.keys(first.reads);
  const contextMatrix = sessionFactMatrixService.buildStateDelta({ query: first.question, decision: { routingPlan: { domains } } });
  const messages = optimizeChatHistory([
    { role: 'user', content: first.question },
    { role: 'assistant', content: renderWorkItems(workItemsIn(outputs), true) },
  ], ACTIVE_WINDOW_MESSAGES, HISTORY_TOKEN_BUDGET, contextMatrix);
  return { messages, recordFocus: focus };
}

async function main(only) {
  useSampleWorkspace();
  const tools = { jira: await getJiraTools(), github: await getGithubTools(), notion: await getNotionTools() };
  await initializeIntegrationReader({ toolGroups: tools });
  const service = new LangGraphAgentService();
  const cases = [
    ...FOLLOW_UPS.map(([last, question, test, domains = Object.keys(FIRST[last].reads)]) => ({ kind: 'follow-up', last, question, domains, test: all(FIRST[last].found, test) })),
    ...NEW_QUESTIONS.map(([last, question, domains, test]) => ({ kind: 'new', last, question, domains, test })),
  ].filter((c) => !only || c.kind === only || c.question.includes(only));
  const passed = { 'follow-up': 0, new: 0 };
  let ms = 0;
  for (const { kind, last, question, domains, test } of cases) {
    const options = { ...(await answered(FIRST[last], tools)), checkIntegrationAuth: false };
    const startedAt = Date.now();
    const plan = (await service.planFollowUp(question, options)) || (await service.routeQueryPlan(question, 'full', options));
    let problem = [...plan.domains].sort().join() === [...domains].sort().join() ? null : `planned ${plan.domains.join(', ') || 'no tool'}`;
    if (test && !problem) {
      const decision = { mcpReady: true, reasons: [], toolsUsed: [], ragMode: 'baseline', policy: {} };
      const { answer, evidence } = await service.runEnforcedPolicy(question, plan, decision, options);
      const read = evidence && refsIn(evidence);
      const wrong = (domain) => recordsProblem(read[domain], RECORDS[domain].filter(test).map((r) => r.ref));
      problem = read ? domains.map(wrong).find(Boolean) || null : `no records read: ${answer.slice(0, 80)}`;
    }
    const took = Date.now() - startedAt;
    ms += took;
    if (!problem) passed[kind] += 1;
    process.stdout.write(`${problem ? 'FAIL' : 'ok  '} ${kind.padEnd(9)} ${last.padEnd(11)} ${question} (${took} ms)${problem ? `  <- ${problem}` : ''}\n`);
  }
  const count = (kind) => cases.filter((c) => c.kind === kind).length;
  process.stdout.write(`Follow-ups ${passed['follow-up']}/${count('follow-up')}, new questions ${passed.new}/${count('new')} correct. ${Math.round(ms / cases.length)} ms per question\n`);
  process.exit(passed['follow-up'] + passed.new === cases.length ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  applyLangfuseOptIn();
  await main(process.argv[2]);
}
