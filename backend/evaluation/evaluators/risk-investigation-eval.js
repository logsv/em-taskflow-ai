/**
 * Does the risk investigator find the cause the records state, name the right record, and say
 * "cause not found" when they state none? Uses the local model on fixed records.
 *
 *   node evaluation/evaluators/risk-investigation-eval.js [stalled_pr|blocked_ticket|sprint_at_risk]
 */
import { fileURLToPath } from 'node:url';
import { applyLangfuseOptIn } from '../langfuseOptIn.js';
import { investigateRisk } from '../../src/agent/riskInvestigator.js';
import { unevenWork } from '../../src/domain/risks.js';

const pr = (facts, links = []) => ({ facts: { title: 'Add saved cards', state: 'open', author: 'sam', hours_open: 72, why_not_merged: [], description: null, ...facts }, links });
const ticket = (facts, links = []) => ({ facts: { title: 'Card vault API', status: 'To Do', assignee: 'Priya', priority: 'High', due: null, last_updated: null, problems: [], description: null, ...facts }, links });
const sprint = ({ open_tickets_per_assignee: open = { Priya: 4, Sam: 3, Lee: 3 }, ...facts }, links = []) => ({ facts: { name: 'Sprint 3', ends: '2026-12-29', tickets_done: 2, tickets_total: 12, open_tickets: 10, not_started: 3, open_tickets_per_assignee: open, uneven_work: unevenWork(open), tickets_with_problems: [], ...facts }, links });

const STALLED = { rule: 'stalled_pr', recordId: '#7', title: 'Add saved cards', figures: { hours_open: 72, why: [] } };
const BLOCKED = { rule: 'blocked_ticket', recordId: 'ENG-1', title: 'Saved cards checkout', figures: { reasons: ['Blocked: it waits on ENG-2.'] } };
const SPRINT = { rule: 'sprint_at_risk', recordId: 'sprint 3', title: 'Sprint 3', figures: { tickets_done: 2, tickets_total: 12, done_pct: 17, time_used_pct: 60 } };

/** [name, risk, records, expected]. expected: null when the records state no cause, else the record it must name and what the cause says. */
const CASES = [
  ['conflicts', STALLED, { '#7': pr({ why_not_merged: ['has merge conflicts'] }) }, { record: '#7', cause: /conflict/i }],
  ['no reviewer', STALLED, { '#7': pr({ why_not_merged: ['has no reviewer'] }) }, { record: '#7', cause: /review/i }],
  ['waits on a blocked ticket', STALLED, {
    '#7': pr({ why_not_merged: ['is still a draft'], description: 'Implements ENG-2. Cannot be finished before that ticket is unblocked.' }, ['ENG-2']),
    'ENG-2': ticket({ status: 'Blocked', problems: ['Blocked: its status is "Blocked".'], description: 'Waiting for the payment provider to send API keys.' }),
  }, { record: 'ENG-2', cause: /provider|API key|blocked/i }],
  ['missing data', STALLED, { '#7': pr({}) }, null],
  ['description without a reason', STALLED, { '#7': pr({ description: 'Lets customers save a card and pay with it later.' }) }, null],
  ['blocker without an owner', BLOCKED, {
    'ENG-1': ticket({ title: 'Saved cards checkout', status: 'In Progress', problems: ['Blocked: it waits on ENG-2.'] }, ['ENG-2']),
    'ENG-2': ticket({ assignee: 'nobody' }),
  }, { record: 'ENG-2', cause: /nobody|assign|owner|not started/i }],
  ['blocker of the blocker', BLOCKED, {
    'ENG-1': ticket({ title: 'Saved cards checkout', status: 'In Progress', problems: ['Blocked: it waits on ENG-2.'] }, ['ENG-2']),
    'ENG-2': ticket({ status: 'In Progress', problems: ['Blocked: it waits on ENG-3.'] }, ['ENG-3']),
    'ENG-3': ticket({ title: 'Security review of card storage', status: 'To Do', assignee: 'nobody', problems: ['Due 2026-12-20, 7 days ago, and not done.'] }),
  }, { record: 'ENG-3', cause: /ENG-3|security review|overdue|assign/i }],
  ['reason in the description', { ...BLOCKED, figures: { reasons: ['Blocked: it is flagged.'] } }, {
    'ENG-1': ticket({ title: 'Saved cards checkout', status: 'In Progress', problems: ['Blocked: it is flagged.'], description: 'On hold until legal approves the new terms of service.' }),
  }, { record: 'ENG-1', cause: /legal/i }],
  ['missing data', { ...BLOCKED, figures: { reasons: ['Blocked: it is flagged.'] } }, {
    'ENG-1': ticket({ title: 'Saved cards checkout', status: 'In Progress', problems: ['Blocked: it is flagged.'] }),
  }, null],
  ['description without a reason', { ...BLOCKED, figures: { reasons: ['Blocked: it is flagged.'] } }, {
    'ENG-1': ticket({ title: 'Saved cards checkout', status: 'In Progress', problems: ['Blocked: it is flagged.'], description: 'As a customer I can pay with a saved card.' }),
  }, null],
  ['one ticket blocks the others', SPRINT, {
    'sprint 3': sprint({ tickets_with_problems: [{ ticket: 'ENG-1', title: 'Checkout', problems: ['Blocked: it waits on ENG-2.'] }, { ticket: 'ENG-4', title: 'Refunds', problems: ['Blocked: it waits on ENG-2.'] }, { ticket: 'ENG-5', title: 'Receipts', problems: ['Blocked: it waits on ENG-2.'] }] }, ['ENG-1', 'ENG-4', 'ENG-5']),
    'ENG-1': ticket({ title: 'Checkout', problems: ['Blocked: it waits on ENG-2.'] }, ['ENG-2']),
    'ENG-4': ticket({ title: 'Refunds', problems: ['Blocked: it waits on ENG-2.'] }, ['ENG-2']),
    'ENG-5': ticket({ title: 'Receipts', problems: ['Blocked: it waits on ENG-2.'] }, ['ENG-2']),
    'ENG-2': ticket({ assignee: 'nobody' }),
  }, { cause: /ENG-2/ }],
  ['one person holds the work', SPRINT, { 'sprint 3': sprint({ open_tickets_per_assignee: { Priya: 9, Sam: 1 } }) }, { record: 'sprint 3', cause: /Priya/ }],
  ['missing data', SPRINT, { 'sprint 3': sprint({ open_tickets_per_assignee: {}, not_started: null, open_tickets: null }) }, null],
];

/** What is wrong with a finding, or null. */
export function problemWith(finding, expected) {
  if (!expected) return finding.causeFound ? `found a cause that no record states: ${finding.cause}` : null;
  if (!finding.causeFound) return 'cause not found';
  if (expected.record && !finding.records.some((r) => r.id === expected.record)) return `names ${finding.records.map((r) => r.id).join(', ')}, not ${expected.record}`;
  return expected.cause.test(finding.cause) ? null : `other cause: ${finding.cause}`;
}

async function main(only) {
  const cases = CASES.filter(([, risk]) => !only || risk.rule === only);
  let passed = 0;
  const cost = { calls: 0, ms: 0 };
  for (const [name, risk, records, expected] of cases) {
    const finding = await investigateRisk(risk, { readRecord: async (id) => ({ record: { url: null, ...records[id] } }) });
    const problem = problemWith(finding, expected);
    if (!problem) passed += 1;
    cost.calls += finding.modelCalls;
    cost.ms += finding.ms;
    process.stdout.write(`${problem ? 'FAIL' : 'ok  '} ${risk.rule.padEnd(14)} ${name}: ${finding.modelCalls} calls, ${finding.ms} ms, ${finding.cause || 'cause not found'}${problem ? `  <- ${problem}` : ''}\n`);
  }
  process.stdout.write(`${passed}/${cases.length} correct. Per risk: ${(cost.calls / cases.length).toFixed(1)} model calls, ${Math.round(cost.ms / cases.length)} ms\n`);
  process.exit(passed === cases.length ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  applyLangfuseOptIn();
  await main(process.argv[2]);
}
