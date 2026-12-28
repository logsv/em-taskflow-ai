import { classifyFastPath } from '../../src/agent/llmRouter.js';
import { optimizeChatHistory } from '../../src/application/chat/ChatApplicationService.js';

describe('Router fast path and chat history', () => {
  describe('LLM Pre-Router Fast Classifier (classifyFastPath)', () => {
    it('should route attachment queries directly to ATTACHMENT_DIRECT fast-path', () => {
      const res = classifyFastPath('[attachment: resume.pdf]\n# document executive context:\nSample text', {});
      expect(res).toBeDefined();
      expect(res.intent_type).toBe('ATTACHMENT_DIRECT');
      expect(res.must_use_tools).toBe(false);
    });

    it('should bypass fast-path for domain queries containing DORA/SOP/OKR keywords', () => {
      expect(classifyFastPath('What is our DORA lead time rating?', {})).toBeNull();
      expect(classifyFastPath('Audit PR compliance against SOP-01', {})).toBeNull();
      expect(classifyFastPath('Check Q3 OKR progress', {})).toBeNull();
    });

    it('should route greetings and pure code requests to fast-path', () => {
      const res = classifyFastPath('hello there', {});
      expect(res).toBeDefined();
      expect(res.intent_type).toBe('DIRECT_LLM');
    });
  });

  describe('Chat History Sliding Window & Anchoring (optimizeChatHistory)', () => {
    it('should maintain active 8 turns verbatim and anchor older turns in summary block', () => {
      const messages = Array.from({ length: 14 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i + 1} message content`,
      }));

      const optimized = optimizeChatHistory(messages, 8);
      expect(optimized.length).toBeLessThanOrEqual(10);
      expect(optimized[0].role).toBe('system');
      expect(optimized[0].content).toContain('Conversation Summary Anchor');
    });
  });
});
