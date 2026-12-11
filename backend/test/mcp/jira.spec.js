import jiraClient from '../../src/integrations/clients/JiraClient.js';
import { createNativeJiraTools } from '../../src/mcp/jira.js';

const jiraSearch = () => createNativeJiraTools().find((t) => t.name === 'jira_search');

describe('Jira MCP tools: an unavailable source is not zero data (E2E 2026-12-08)', () => {
  it('jira_search reports UNAVAILABLE with no counts or lists when the call fails', async () => {
    spyOn(jiraClient, 'searchJql').and.rejectWith(new Error('Jira not configured'));
    const out = JSON.parse(await jiraSearch().func({}));
    expect(out.status).toBe('UNAVAILABLE');
    expect(out.message).toContain('Jira not configured');
    for (const field of ['total', 'issues', 'blocked_tickets', 'missed_deadline_tickets']) {
      expect(out[field]).toBeUndefined();
    }
  });

  it('jira_search returns the live total and issues when the call succeeds', async () => {
    spyOn(jiraClient, 'searchJql').and.resolveTo({ total: 1, issues: [{ key: 'ENG-2', fields: { summary: 'Waiting', status: { name: 'Blocked' } } }] });
    const out = JSON.parse(await jiraSearch().func({}));
    expect(out.total).toBe(1);
    expect(out.issues[0]).toEqual(jasmine.objectContaining({ key: 'ENG-2', status: 'Blocked' }));
  });
});
