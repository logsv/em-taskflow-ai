import { describeWorkItems, onlyWorkItems, workItemsIn, renderWorkItems } from '../../src/agent/workItems.js';
import { composeFinalAnswer, dropUnknownLinks } from '../../src/agent/summaryAgent.js';
import { understandRequest } from '../../src/agent/understandRequest.js';

const issue = (key, priority, extra = {}) => ({ key, summary: `Title ${key}`, status: 'To Do', assignee: 'Alex Kumar', due_date: null, priority, url: `https://acme.atlassian.net/browse/${key}`, ...extra });
const jira = (issues, extra = {}) => JSON.stringify({ total: issues.length, issues, source: 'jira_live_api', ...extra });
const github = JSON.stringify({ total_count: 1, items: [{ number: 7, title: 'Fix a | b', state: 'open', html_url: 'https://github.com/acme/web/issues/7', user: 'alex' }], source: 'github_live_api' });

describe('work items shown with their links', () => {
  it('lists every ticket with its link, important ones first, and never invents a priority', () => {
    const text = renderWorkItems(workItemsIn([jira([issue('ENG-1', 'Medium'), issue('ENG-2', null), issue('ENG-3', 'High')])]), true);
    expect(text).toContain('**Jira (3)**\n3 To Do · 1 Medium priority, 1 no priority, 1 High priority · 3 Alex Kumar');
    expect(text.indexOf('ENG-3')).toBeLessThan(text.indexOf('ENG-1'));
    expect(text).toContain('[ENG-2](https://acme.atlassian.net/browse/ENG-2) | Title ENG-2 | To Do | not set | Alex Kumar | — |');
  });

  it('says when a system holds more than is shown', () => {
    expect(renderWorkItems(workItemsIn([jira([issue('ENG-1', 'Low')], { total: 57 })]), true)).toContain('**Jira (1 of 57)**');
    expect(renderWorkItems(workItemsIn([jira([issue('ENG-1', 'Low')], { more: true })]), true)).toContain('**Jira (first 1, Jira has more)**');
  });

  it('keeps the systems apart and a title with a pipe in its own cell', () => {
    const text = renderWorkItems(workItemsIn(['Reply from a worker', jira([issue('ENG-1', 'Low')]), github]), true);
    expect(text).toContain('**GitHub (1)**');
    expect(text).toContain('| [#7](https://github.com/acme/web/issues/7) | Fix a \\| b | open | alex |');
  });

  it('still lists one system when another found nothing', () => {
    const none = JSON.stringify({ total_count: 0, items: [], source: 'github_live_api' });
    expect(onlyWorkItems([jira([issue('ENG-1', 'Low')]), none])).toBeTrue();
    expect(renderWorkItems(workItemsIn([jira([issue('ENG-1', 'Low')]), none]), true)).toContain('**GitHub**: none found.');
    expect(onlyWorkItems([jira([issue('ENG-1', 'Low')]), JSON.stringify({ events: [] })])).toBeFalse();
  });

  it('lists Notion tasks and names a system that could not be read', () => {
    const notion = JSON.stringify({ tasks: [{ title: 'ATDs of Console', status: 'To Do', priority: 'High', due: null, url: 'https://app.notion.com/p/1', database: 'Tasks' }], more: false, source: 'notion_live_api' });
    const down = JSON.stringify({ status: 'UNAVAILABLE', service: 'jira', message: 'timeout' });
    const groups = workItemsIn([down, notion]);
    expect(renderWorkItems(groups, true)).toContain('| [ATDs of Console](https://app.notion.com/p/1) | Tasks | To Do | High | — |');
    expect(renderWorkItems(groups, true)).toContain('**Jira**: could not be read');
    expect(describeWorkItems(groups)).toContain('Jira: could not be read');
    expect(onlyWorkItems([down, notion])).toBeTrue();
    expect(onlyWorkItems([down])).toBeFalse();
  });

  it('shows only the high priority ones as background, and nothing when there are none', () => {
    const delivery = { domain: 'delivery', data: { high_priority_tickets: [issue('ENG-3', 'High')] } };
    expect(renderWorkItems(workItemsIn([delivery]), false)).toBe('**High priority**\n- [ENG-3](https://acme.atlassian.net/browse/ENG-3): Title ENG-3 (High, To Do, Alex Kumar)');
    expect(renderWorkItems(workItemsIn([jira([issue('ENG-1', 'Medium')])]), false)).toBe('');
  });
});

describe('the summary agent decides which work items an answer shows', () => {
  const value = { headline: 'Open tickets', answer: 'One ticket is open.', key_findings: [], risks: [], decisions_needed: [], next_steps: [] };
  const compose = (evidence, asked) => {
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { ...value, user_asks_for: asked }, attempts: 1 });
    const decision = { selectedPath: 'integration-agents', reasons: [], verification: { grounded: true } };
    return composeFinalAnswer({ query: 'q', draft: 'One ticket.', evidence, decision, llm }).then((answer) => ({ answer, schema: llm.calls.mostRecent().args[0].schema }));
  };

  it('adds the list the model asked for, and no list when the user wants something else', async () => {
    expect((await compose(['Successfully transferred to jira_agent', jira([issue('ENG-1', 'Low')])], 'the_records')).answer).toContain('[ENG-1](https://acme.atlassian.net/browse/ENG-1)');
    const many = jira([1, 2, 3, 4, 5, 6].map((n) => issue(`ENG-${n}`, 'Low')));
    expect((await compose([many], 'something_else')).answer).not.toContain('ENG-1');
    // A short list is always shown, so its links are there.
    expect((await compose([jira([issue('ENG-1', 'Low')])], 'something_else')).answer).toContain('ENG-1');
  });

  it('writes the answer to a follow-up without the model: a count and the list', async () => {
    const llm = jasmine.createSpy('llm');
    const answerTo = (issues) => composeFinalAnswer({
      query: 'Which of those are overdue?', draft: 'x', evidence: [jira(issues)], llm,
      decision: { selectedPath: 'integration-agents', reasons: [], verification: { grounded: true }, routingPlan: { plan_source: 'follow_up' } },
    });
    expect(await answerTo([issue('ENG-1', 'Low'), issue('ENG-2', 'Low')])).toMatch(/^### 2 of those records match\n\n\*\*Jira \(2\)\*\*/);
    expect(await answerTo([issue('ENG-1', 'Low')])).toContain('ENG-1');
    expect(llm).not.toHaveBeenCalled();
  });

  it('rejects a count that only appears inside a ticket key', async () => {
    const llm = async () => ({ value: { ...value, answer: 'There are 30 tickets.', user_asks_for: 'something_else' }, attempts: 1 });
    const decision = { selectedPath: 'integration-agents', reasons: [], verification: { grounded: true } };
    const answer = await composeFinalAnswer({ query: 'How many?', draft: 'Two tickets.', evidence: [jira([issue('ENG-30', 'Low'), issue('ENG-1', 'Low')])], decision, llm });
    expect(answer).not.toContain('There are 30');
    expect(answer).toContain('**Jira (2)**');
  });

  it('is only asked to decide when the tools returned work items', async () => {
    expect((await compose([jira([issue('ENG-1', 'Low')])], 'the_records')).schema.safeParse(value).success).toBeFalse();
    expect((await compose([JSON.stringify({ events: [] })], undefined)).schema.safeParse(value).success).toBeTrue();
  });
});

describe('describeWorkItems', () => {
  it('gives the model exact counts, so it does not count the records itself', () => {
    const text = describeWorkItems(workItemsIn([jira([issue('ENG-1', 'Medium'), issue('ENG-3', 'High'), issue('ENG-30', 'Medium', { assignee: null })], { total: 57 })]));
    ['57 records found, 3 read', 'only the 3 read, not all 57', 'Jira by priority: 2 Medium, 1 High', 'Jira by assignee: 2 Alex Kumar, 1 unassigned', 'High priority: ENG-3'].forEach((t) => expect(text).toContain(t));
  });
});

describe('understandRequest', () => {
  it('gives the model the conversation and returns its reading of the request', async () => {
    const value = { last_topic: 'open Jira tickets', request: 'List the open Jira tickets with links', clear: true, question: 'Which ticket?' };
    const llm = jasmine.createSpy('llm').and.resolveTo({ value });
    expect(await understandRequest('Give jira link', 'User: List of open Jira tickets', { llm })).toEqual(value);
    expect(llm.calls.mostRecent().args[0].messages[1].content).toBe('User: List of open Jira tickets\n\nRequest: Give jira link');
  });

  it('returns null when the model fails, so the caller keeps its own answer', async () => {
    expect(await understandRequest('q', '', { llm: async () => { throw new Error('down'); } })).toBeNull();
  });
});

describe('links the model wrote itself', () => {
  it('keeps a link the tools returned and drops a made-up or unfinished one to its text', () => {
    const sources = [jira([issue('ENG-1', 'Low')])];
    expect(dropUnknownLinks('[ENG-1](https://acme.atlassian.net/browse/ENG-1), [ENG-2](https://jira.example.com/browse/ENG-2), [ENG-3](', sources))
      .toBe('[ENG-1](https://acme.atlassian.net/browse/ENG-1), ENG-2, ENG-3');
  });
});
