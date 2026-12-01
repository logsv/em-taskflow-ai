import { createUnavailableModel } from '../../src/agent/baseAgent.js';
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
});
