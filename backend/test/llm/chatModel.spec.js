import { createChatModelInstance } from '../../src/llm/index.js';
import { DEFAULT_CHAT_MODEL } from '../../src/llm/models.js';

describe('Ollama chat model used by the agents', () => {
  it('turns Qwen3 thinking off, as the gateway does (thinking left agents without a tool call)', () => {
    const model = createChatModelInstance({ provider: 'ollama', model: DEFAULT_CHAT_MODEL, temperature: 0.1 });
    expect(model.modelKwargs).toEqual(jasmine.objectContaining({ reasoning_effort: 'none' }));
  });
});
