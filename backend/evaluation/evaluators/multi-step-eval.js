/**
 * Questions that need the result of one system to ask the next ("find the blocked tickets, then check
 * their pull requests"). Runs the router path and the step path on the same fixed records and reports
 * correct answers, model calls and time for both (ADR-012, ADR-018).
 *
 *   node evaluation/evaluators/multi-step-eval.js [router|steps] [words of a question]
 */
import { fileURLToPath } from 'node:url';
import { initializeIntegrationReader, readIntegrations } from '../../src/agent/integrationReader.js';
import { getGithubTools } from '../../src/mcp/github.js';
import { getJiraTools } from '../../src/mcp/jira.js';
import { getNotionTools } from '../../src/mcp/notion.js';
import { planSteps, runSteps } from '../../src/agent/steps.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import { applyLangfuseOptIn } from '../langfuseOptIn.js';
import { GITHUB_ITEMS, isFor, isOpen, isOverdue, recordsProblem, refsIn, TICKETS, useSampleWorkspace } from './sample-workspace.js';

const prs = (test) => GITHUB_ITEMS.filter((x) => x.isPr && test(x));
const refs = (records) => records.map((r) => r.ref);
const ticketOf = (pr) => TICKETS.find((t) => t.ref === pr.ticket);
/** Tickets that match, with their pull requests that match. */
const fromTickets = (ticket, pr = () => true) => ({ jira: refs(TICKETS.filter(ticket)), github: refs(prs((x) => ticket(ticketOf(x)) && pr(x))) });
/** Pull requests that match, with their tickets that match. */
const fromPrs = (pr, ticket = () => true) => ({ github: refs(prs(pr)), jira: refs([...new Set(prs(pr).map(ticketOf))].filter(ticket)) });

const isBlocked = (t) => t.status === 'Blocked';
const me = isFor('Sam Rao');

/** [question, one or more accepted sets of records per system]. */
export const CASES = [
  ['Find the blocked tickets, then check whether their pull requests are stuck.', [fromTickets(isBlocked), fromTickets(isBlocked, isOpen)]],
  ['Which overdue Jira tickets have an open pull request in GitHub?', [fromTickets(isOverdue, isOpen)]],
  ['List the open high priority bugs in Jira, then show which of their pull requests are still waiting for review.', [
    fromTickets((t) => isOpen(t) && t.priority === 'High' && t.type === 'Bug', (x) => x.review === 'required'),
    fromTickets((t) => isOpen(t) && t.priority === 'High' && t.type === 'Bug', (x) => x.review === 'required' && isOpen(x))]],
  ['Show the blocked Jira tickets and the GitHub pull requests that belong to them.', [fromTickets(isBlocked), fromTickets(isBlocked, isOpen)]],
  ['Find the tickets that are assigned to Alex and overdue, then find their pull requests.', [fromTickets((t) => isOverdue(t) && isFor('Alex Kumar')(t)), fromTickets((t) => isOverdue(t) && isFor('Alex Kumar')(t), isOpen)]],
  ['Open Jira ticket ENG-8, then show the GitHub pull request linked to it.', [fromTickets((t) => t.ref === 'ENG-8')]],
  ['Which Jira tickets do the open pull requests waiting for my review belong to?', [fromPrs((x) => isOpen(x) && me({ who: x.reviewer }))]],
  ['Find the open pull requests that need changes, then tell me which of their Jira tickets are overdue.', [fromPrs((x) => isOpen(x) && x.review === 'changes_requested', isOverdue)]],
  ["For Priya's open pull requests in GitHub, show the linked Jira tickets.", [fromPrs((x) => isOpen(x) && isFor('Priya Sharma')(x))]],
  ['Look at the pull requests merged in the last 10 days and check whether their Jira tickets are done.', [
    fromPrs((x) => x.merged && x.updatedDaysAgo <= 10), fromPrs((x) => x.merged && x.updatedDaysAgo <= 10, (t) => t.category === 'done')]],
  ["Which of Alex's open pull requests belong to blocked tickets?", [fromPrs((x) => isOpen(x) && isFor('Alex Kumar')(x), isBlocked), fromTickets(isBlocked, (x) => isOpen(x) && isFor('Alex Kumar')(x))]],
  ['Find the overdue tickets that nobody is assigned to, then show their pull requests.', [fromTickets((t) => isOverdue(t) && !t.who), fromTickets((t) => isOverdue(t) && !t.who, isOpen)]],
  ['Do my blocked tickets have approved pull requests?', [fromTickets((t) => isBlocked(t) && me(t), (x) => x.review === 'approved')]],
  ['Show the merged pull requests whose Jira tickets are still blocked.', [fromPrs((x) => x.merged, isBlocked), fromTickets(isBlocked, (x) => x.merged)]],
  ["Take Priya's blocked tickets and tell me who opened their pull requests.", [fromTickets((t) => isBlocked(t) && isFor('Priya Sharma')(t))]],
  ['Read GitHub pull request #105, then show the status of its Jira ticket.', [fromPrs((x) => x.number === 105)]],
];

/** What is wrong with the records that were read, or null. */
function problemWith(outputs, accepted) {
  const read = refsIn(outputs);
  const problems = accepted.map((expected) => Object.keys(expected).map((system) => {
    const problem = recordsProblem(read[system] || { total: 0, refs: [] }, expected[system]);
    return problem && `${system}: ${problem}`;
  }).filter(Boolean));
  return problems.some((p) => p.length === 0) ? null : problems[0].join('; ');
}

/** Each path plans the question its own way and reads the records. Null: it did not choose the integration agents. */
const PATHS = {
  router: async (question, service) => {
    const { domains } = await service.routeQueryPlan(question, 'full', {});
    return domains.every((d) => ['jira', 'github', 'notion'].includes(d)) ? readIntegrations(domains, question) : null;
  },
  steps: async (question) => {
    const plan = await planSteps(question);
    return plan && { ...(await runSteps(plan.steps, question)), plan: plan.reasoning_summary };
  },
};

/** Counts every request to the local model: the agents do not go through the gateway's counters. */
function countModelCalls() {
  const counter = { calls: 0 };
  const send = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (/\/api\/chat$|\/chat\/completions$/.test(String(url?.url || url))) counter.calls += 1;
    return send(url, init);
  };
  return counter;
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function main(only, words = '') {
  useSampleWorkspace();
  await initializeIntegrationReader({ toolGroups: { jira: await getJiraTools(), github: await getGithubTools(), notion: await getNotionTools() } });
  const service = new LangGraphAgentService();
  const model = countModelCalls();
  const cases = CASES.filter(([question]) => question.includes(words));
  const paths = Object.keys(PATHS).filter((p) => !only || p === only);
  const results = Object.fromEntries(paths.map((p) => [p, { correct: 0, ms: [], calls: 0 }]));
  for (const [question, accepted] of cases) {
    for (const path of paths) {
      const callsBefore = model.calls;
      const startedAt = Date.now();
      const outcome = await PATHS[path](question, service);
      const problem = outcome ? problemWith(outcome.toolOutputs, accepted) : 'not sent to the integration agents';
      const ms = Date.now() - startedAt;
      const calls = model.calls - callsBefore;
      results[path].ms.push(ms);
      results[path].calls += calls;
      if (!problem) results[path].correct += 1;
      process.stdout.write(`${problem ? 'FAIL' : 'ok  '} ${path.padEnd(6)} ${question} (${calls} calls, ${ms} ms)${problem ? `  <- ${problem}${outcome?.plan ? `\n       ${outcome.plan}` : ''}` : ''}\n`);
    }
  }
  for (const path of paths) {
    const { correct, ms, calls } = results[path];
    process.stdout.write(`${path}: ${correct}/${cases.length} correct, ${(calls / cases.length).toFixed(1)} model calls per question, median ${median(ms)} ms\n`);
  }
  process.exit(paths.includes('steps') && results.steps.correct < cases.length ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  applyLangfuseOptIn();
  await main(process.argv[2], process.argv[3]);
}
