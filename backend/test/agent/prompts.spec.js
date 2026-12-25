import { expect } from 'chai';
import {
  doraAgentPromptTemplate,
  sbiAgentPromptTemplate,
  peopleAgentPromptTemplate,
  deliveryAgentPromptTemplate,
  supervisorAgentPromptTemplate,
  DIRECT_ANSWER_PROMPT,
  PROMPTS,
  usedPrompt,
} from '../../src/agent/prompts.js';
import { syncPromptsToLangfuse } from '../../evaluation/sync-prompts-to-langfuse.js';

describe('Agent Prompts', () => {
  it('should render DORA agent prompt correctly', async () => {
    const messages = await doraAgentPromptTemplate.invoke({});
    const systemMessage = messages.toChatMessages()[0];
    expect(systemMessage.content).to.include('DORA Metrics Specialist');
  });

  it('should render SBI agent prompt correctly', async () => {
    const messages = await sbiAgentPromptTemplate.invoke({});
    const systemMessage = messages.toChatMessages()[0];
    expect(systemMessage.content).to.include('SBI Coaching & Feedback Specialist');
  });

  it('should render People agent prompt correctly', async () => {
    const messages = await peopleAgentPromptTemplate.invoke({});
    const systemMessage = messages.toChatMessages()[0];
    expect(systemMessage.content).to.include('People Management Specialist');
  });

  it('should render Delivery agent prompt correctly', async () => {
    const messages = await deliveryAgentPromptTemplate.invoke({});
    const systemMessage = messages.toChatMessages()[0];
    expect(systemMessage.content).to.include('Delivery & Bottleneck Specialist');
  });

  it('should render Supervisor agent prompt correctly', async () => {
    const messages = await supervisorAgentPromptTemplate.invoke({});
    const systemMessage = messages.toChatMessages()[0];
    expect(systemMessage.content).to.include('You are a supervisor agent');
  });

  it('names every known prompt from the messages a model call sends', () => {
    for (const { name, text, fingerprint } of PROMPTS) {
      const sent = `${text.replace(/\{\w+\}/g, 'filled in')}\n\nMore context`;
      expect(usedPrompt([{ content: sent }]), name).to.deep.equal({ promptName: name, promptFingerprint: fingerprint });
    }
    expect(usedPrompt([{ content: 'Some other prompt' }])).to.deep.equal({});
    expect(usedPrompt(undefined)).to.deep.equal({});
  });

  it('publishes a prompt to Langfuse only when its text changed', async () => {
    const stored = new Map();
    const langfuse = {
      api: { prompts: { get: async (name) => { if (stored.has(name)) return stored.get(name); throw Object.assign(new Error('not found'), { statusCode: 404 }); } } },
      prompt: { create: async (body) => { stored.set(body.name, body); } },
    };
    expect((await syncPromptsToLangfuse({ langfuse })).published).to.have.length(PROMPTS.length);
    expect((await syncPromptsToLangfuse({ langfuse })).published).to.deep.equal([]);

    stored.get('direct-answer').prompt = 'edited in Langfuse';
    expect((await syncPromptsToLangfuse({ langfuse })).published).to.deep.equal(['direct-answer']);
    expect(stored.get('direct-answer').prompt).to.equal(DIRECT_ANSWER_PROMPT);
  });

  it('returns an error when the Langfuse keys are missing instead of stopping the process', async () => {
    const saved = process.env.LANGFUSE_PUBLIC_KEY;
    delete process.env.LANGFUSE_PUBLIC_KEY;
    try {
      const result = await syncPromptsToLangfuse();
      expect(result.success).to.equal(false);
      expect(result.error).to.include('credentials missing');
    } finally {
      if (saved !== undefined) process.env.LANGFUSE_PUBLIC_KEY = saved;
    }
  });
});
