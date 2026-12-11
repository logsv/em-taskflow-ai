import { createUnavailableModel, safeExecuteMCPTool } from '../../src/agent/baseAgent.js';
import { jiraClient } from '../../src/integrations/clients/JiraClient.js';
import { auditReportTool } from '../../src/agent/criticAgent.js';
import { AppError, classifyError } from '../../src/core/errors.js';

describe('No mock or dummy responses in the request flow', () => {
  describe('createUnavailableModel (used when the chat model cannot be created)', () => {
    it('never answers with canned text: every call fails with LLM_UNAVAILABLE', async () => {
      const model = createUnavailableModel(new Error('ollama config missing'));
      expect(model.bindTools([])).toBe(model);
      let thrown = null;
      try {
        await model.invoke('hello');
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toEqual(jasmine.any(AppError));
      expect(classifyError(thrown).code).toBe('LLM_UNAVAILABLE');
      expect(classifyError(thrown).status).toBe(503);
    });
  });

  describe('critic audit fallback', () => {
    it('scans the real draft instead of returning canned "all clean" values', async () => {
      const draft = 'Alex was lazy and wrote 4000 lines of code; uptime improved 140%.';
      const data = await auditReportTool.dbCacheFallback('default', { draft_response: draft });
      expect(data.draft_length).toBe(draft.length);
      expect(data.hasVanityMetrics).toBe(true);
      expect(data.hasAccusatoryLanguage).toBe(true);
      expect(data.invalidPercentages).toBe(true);
      expect(data.markdownLinksCount).toBe(0);
    });

    it('does not pass an empty draft as having numbers or links', async () => {
      const data = await auditReportTool.dbCacheFallback('default', { draft_response: '' });
      expect(data.draft_length).toBe(0);
      expect(data.hasNumbers).toBe(false);
      expect(data.markdownLinksCount).toBe(0);
    });
  });

  describe('safeExecuteMCPTool timeout', () => {
    const slowSearch = (ms) => new Promise((resolve) => {
      setTimeout(() => resolve({ total: 1, issues: [{ key: 'SCRUM-1', fields: { summary: 'Slow remote search', status: { name: 'To Do' } } }] }), ms);
    });

    it('waits for a remote search slower than 2.5 s (Atlassian MCP takes ~2.4–2.7 s)', async () => {
      spyOn(jiraClient, 'searchJql').and.callFake(() => slowSearch(3000));
      const res = await safeExecuteMCPTool('jira_search', { jql: 'statusCategory != Done' });
      expect(res?.issues?.[0]?.key).toBe('SCRUM-1');
    }, 15000);

    it('still gives up on a call that does not answer, returning null (reported as unavailable)', async () => {
      spyOn(jiraClient, 'searchJql').and.returnValue(new Promise(() => {}));
      expect(await safeExecuteMCPTool('jira_search', { jql: 'statusCategory != Done' }, 50)).toBeNull();
    });
  });
});
