import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { followUpPlan, recordsAskedAbout } from '../../src/agent/followUp.js';
import { createIntegrationReadTool, runWithIntegrationEvidence } from '../../src/agent/integrationAgents.js';
import { createNativeGithubTools } from '../../src/mcp/github.js';
import { createNativeJiraTools } from '../../src/mcp/jira.js';
import { createNativeNotionTools } from '../../src/mcp/notion.js';
import githubClient from '../../src/integrations/clients/GitHubClient.js';
import jiraClient from '../../src/integrations/clients/JiraClient.js';
import notionClient from '../../src/integrations/clients/NotionClient.js';

const JIRA = { integration: 'jira', tool: 'jira_search', args: { jql: 'statusCategory != Done ORDER BY updated DESC', max_results: 50, full: true }, ids: ['ENG-1', 'ENG-2'] };
const GITHUB = { integration: 'github', tool: 'search_issues', args: { query: 'is:pr is:open author:priyas', full: true }, ids: ['7', '9'] };
const NOTION = { integration: 'notion', tool: 'notion_list_tasks', args: {}, ids: ['https://notion.so/a', 'https://notion.so/b'] };

describe('Follow-up questions about the last answer (SCRUM-65)', () => {
  describe('recordsAskedAbout', () => {
    const says = (same) => jasmine.createSpy('llm').and.resolveTo({ value: { same_records: same } });

    it('asks the model, with what the last answer listed', async () => {
      const llm = says(true);
      expect(await recordsAskedAbout('Which of those are overdue?', { focus: [JIRA], lastQuestion: 'Show open tickets', llm })).toEqual([JIRA]);
      const sent = llm.calls.mostRecent().args[0].messages[1].content;
      expect(sent).toContain('Show open tickets');
      expect(sent).toContain('2 Jira records');
      expect(await recordsAskedAbout('What do those mean for our DORA metrics?', { focus: [JIRA], llm: says(false) })).toEqual([]);
    });

    it('takes a question of its own as new without asking the model', async () => {
      const llm = says(true);
      for (const question of ['Show all open pull requests', 'Thanks!', 'Which of those are discussed in Slack?', 'How is the current sprint going?']) {
        expect(await recordsAskedAbout(question, { focus: [JIRA], llm })).withContext(question).toEqual([]);
      }
      expect(await recordsAskedAbout('Which of those are overdue?', { focus: null, llm })).toEqual([]);
      expect(llm).not.toHaveBeenCalled();
    });

    it('is a new question when the model cannot be reached', async () => {
      const llm = jasmine.createSpy('llm').and.rejectWith(new Error('down'));
      expect(await recordsAskedAbout('Which of those are overdue?', { focus: [JIRA], llm })).toEqual([]);
    });

    it('asks only the systems that can answer', async () => {
      const focus = [JIRA, GITHUB, NOTION];
      expect(await recordsAskedAbout('Which of those are overdue?', { focus, llm: says(true) })).toEqual([JIRA, NOTION]);
      expect(await recordsAskedAbout('Which of those in Notion are mine?', { focus, llm: says(true) })).toEqual([NOTION]);
      expect(followUpPlan(focus).domains).toEqual(['jira', 'github', 'notion']);
    });
  });

  describe('searches', () => {
    const issue = (key, due) => ({ key, fields: { summary: key, status: { name: 'To Do', statusCategory: { key: 'new' } }, duedate: due } });
    const readWithin = (last, tools, options) => runWithIntegrationEvidence(() => createIntegrationReadTool(last.integration, tools).invoke(options), '', [last]);

    it('keep every record that was found, not only the listed ones, and do not show the IDs', async () => {
      spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: Array.from({ length: 60 }, (_, i) => issue(`ENG-${i}`)), total: 60, more: false, complete: true });
      const { focus, outputs } = await runWithIntegrationEvidence(() => createIntegrationReadTool('jira', createNativeJiraTools()).invoke({ status: 'open' }));
      expect(focus[0].ids.length).toBe(60);
      expect(JSON.parse(outputs[0]).issues.length).toBe(50);
      expect(outputs[0]).not.toContain('record_ids');
    });

    it('keep no IDs when Jira had more than was read', async () => {
      spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: [issue('ENG-1')], total: 5000, more: true, complete: false });
      const { focus } = await runWithIntegrationEvidence(() => createIntegrationReadTool('jira', createNativeJiraTools()).invoke({ issue_type: 'Bug' }));
      expect(focus.length).toBe(1);
      expect('ids' in focus[0]).toBeFalse();
      await readWithin(focus[0], createNativeJiraTools(), { overdue: true });
      expect(jiraClient.searchAll.calls.mostRecent().args[0]).toMatch(/^\(issuetype = Bug\) AND duedate < startOfDay\(\)/);
    });

    it('look only at the Jira tickets of the last answer', async () => {
      const search = spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: [issue('ENG-2', '2020-01-01')], total: 1, more: false, complete: true });
      const { outputs, focus } = await readWithin(JIRA, createNativeJiraTools(), { overdue: true });
      expect(search.calls.mostRecent().args[0]).toBe('key in (ENG-1, ENG-2) AND duedate < startOfDay() AND statusCategory != Done ORDER BY updated DESC');
      expect(JSON.parse(outputs[0]).note).toBe('1 of the 2 records from the last answer match (overdue: yes).');
      expect(focus[0].ids).toEqual(['ENG-2']);
    });

    it('read all of them again when nothing narrows them', async () => {
      const search = spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: [], total: 0, more: false, complete: true });
      const { outputs } = await readWithin(JIRA, createNativeJiraTools(), {});
      expect(JSON.parse(outputs[0]).note).toContain('no condition was applied');
      expect(search.calls.mostRecent().args[0]).toBe('key in (ENG-1, ENG-2) ORDER BY updated DESC');
    });

    it('keep the old records when none match, so the next question still has some', async () => {
      spyOn(jiraClient, 'searchAll').and.resolveTo({ issues: [], total: 0, more: false, complete: true });
      expect((await readWithin(JIRA, createNativeJiraTools(), { status: 'blocked' })).focus).toEqual([JIRA]);
    });

    it('open a single ticket as usual', async () => {
      const getIssue = new DynamicStructuredTool({ name: 'jira_get_issue', description: 'one', schema: z.object({ issue_key: z.string() }), func: async ({ issue_key }) => JSON.stringify({ key: issue_key }) });
      const { outputs, focus } = await readWithin(JIRA, [...createNativeJiraTools().filter((t) => t.name !== 'jira_get_issue'), getIssue], { issue_key: 'ENG-9' });
      expect(outputs).toEqual(['{"key":"ENG-9"}']);
      expect(focus).toEqual([]);
    });

    it('add to the GitHub search and drop the numbers that were not in the last answer', async () => {
      const item = (number) => ({ number, title: `PR ${number}`, state: 'closed' });
      const search = spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 3, items: [item(7), item(8), item(9)] });
      const { outputs, focus } = await readWithin(GITHUB, createNativeGithubTools(), { type: 'issue', state: 'merged' });
      expect(search.calls.mostRecent().args[0]).toBe('is:pr is:merged author:priyas');
      expect(JSON.parse(outputs[0]).total_count).toBe(2);
      expect(focus[0].ids).toEqual(['7', '9']);
    });

    it('take no "nobody" for pull requests, which always have an author', async () => {
      const search = spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 0, items: [] });
      const { asks, focus } = await readWithin(GITHUB, createNativeGithubTools(), { person: 'nobody' });
      expect(asks).toEqual([]);
      expect(search.calls.mostRecent().args[0]).toBe('is:pr is:open author:priyas');
      expect(focus).toEqual([GITHUB]);
    });

    it('say so when GitHub had too many matches to check', async () => {
      spyOn(githubClient, 'searchIssues').and.resolveTo({ total_count: 400, items: [{ number: 7, title: 'PR 7', state: 'closed' }] });
      const { outputs } = await readWithin(GITHUB, createNativeGithubTools(), { state: 'closed' });
      expect(JSON.parse(outputs[0]).note).toContain('more matches than could be checked');
    });

    it('look only at the Notion tasks of the last answer, by topic too', async () => {
      const task = (title, id) => ({ title, url: `https://notion.so/${id}`, status: 'To do', due: null, assignee: null });
      spyOn(notionClient, 'listOpenTasks').and.resolveTo({ tasks: [task('Hiring plan', 'a'), task('Budget', 'b'), task('Hiring page', 'c')], more: false });
      const { outputs } = await readWithin(NOTION, createNativeNotionTools(), { text: 'hiring' });
      expect(JSON.parse(outputs[0]).tasks.map((t) => t.title)).toEqual(['Hiring plan']);
      const nobody = await readWithin(NOTION, createNativeNotionTools(), { tasks: true, person: 'nobody' });
      expect(JSON.parse(nobody.outputs[0]).total).toBe(2);
    });
  });
});
