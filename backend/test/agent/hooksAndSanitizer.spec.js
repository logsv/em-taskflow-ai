import { expect } from 'chai';
import { missingToolInput, sanitizeToolInput, wrapToolForResiliency } from '../../src/mcp/index.js';

describe('Tool input sanitizer', () => {
  describe('missing tool input', () => {
    it('never fills in a value the caller did not give', () => {
      for (const [tool, field] of [['search_issues', 'query'], ['issue_read', 'issue_number'], ['jira_search', 'jql'], ['jira_get_issue', 'issue_key'], ['notion_search', 'query'], ['notion_get_page', 'page_id'], ['slack_search_messages', 'query']]) {
        const input = sanitizeToolInput({}, tool);
        expect(input[field], tool).to.equal(undefined);
        expect(JSON.parse(missingToolInput(tool, input)).status, tool).to.equal('INVALID_INPUT');
      }
    });

    it('keeps a pull request search a pull request search', () => {
      const { query } = sanitizeToolInput({ query: 'type:pr is:merged' }, 'search_issues');
      expect(query).to.include('type:pr');
      expect(query).to.not.include('is:issue');
      expect(missingToolInput('search_issues', { query })).to.equal(null);
    });

    it('asks for the type when a GitHub search names none', () => {
      expect(missingToolInput('search_issues', { query: 'is:open' })).to.include('is:pr');
    });
  });

  describe('sanitizeToolInput', () => {
    it('should clean string nulls, empty strings, and coerce numeric parameters', () => {
      const rawInput = {
        query: 'is:open',
        owner: 'null',
        repo: '',
        page: '1',
        perPage: '100',
        order: null,
      };

      const clean = sanitizeToolInput(rawInput);
      expect(clean).to.deep.equal({
        query: 'is:open',
        page: 1,
        perPage: 100,
      });
    });

    it('should sanitize input transparently via wrapToolForResiliency', async () => {
      let passedInput = null;
      const mockTool = {
        name: 'test_tool',
        invoke: async (input) => {
          passedInput = input;
          return 'ok';
        },
      };

      const wrapped = wrapToolForResiliency(mockTool);
      await wrapped.invoke({ query: 'test', page: '2', owner: 'undefined' });

      expect(passedInput).to.deep.equal({
        query: 'test',
        page: 2,
      });
    });
  });
});
