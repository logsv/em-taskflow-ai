import sinon from 'sinon';
import {
  asksDocumentLibrary, attachmentsToSave, documentsNamedBy, isOverviewQuestion, latestThreadAttachment,
  pastedAttachmentName, threadAttachmentUse, withoutPastedDocument,
} from '../../src/services/documentFollowUp.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import ragService from '../../src/rag/index.js';
import { ChatApplicationService } from '../../src/application/chat/ChatApplicationService.js';
import { setChatModel, resetChatModel } from '../../src/llm/index.js';

const NAME = '[Guide]Data notes (7).pdf';
const pasted = { role: 'user', content: `[Attachment: ${NAME}] Find important pointers\nUser simulation never claims it ran commands.`, metadata: {} };
const fileAnswer = { role: 'assistant', content: 'Pointers', metadata: { routingPlan: { intent_type: 'ATTACHMENT_DIRECT' }, selectedPath: 'direct-llm-fastpath' } };
const doraTurns = [{ role: 'user', content: 'DORA metrics' }, { role: 'assistant', content: 'Elite', metadata: { routingPlan: { domains: ['dora'] } } }];

describe('documentFollowUp', () => {
  it('reads a file name that contains brackets', () => {
    expect(pastedAttachmentName(pasted.content)).toBe(NAME);
    expect(pastedAttachmentName('[Attachment: notes] hi')).toBe('notes');
    expect(pastedAttachmentName('no file')).toBeNull();
  });

  it('finds the latest file of the thread and whether the last answer was about it', () => {
    expect(latestThreadAttachment([pasted, fileAnswer])).toEqual(jasmine.objectContaining({ filename: NAME, active: true }));
    expect(latestThreadAttachment([pasted, fileAnswer, ...doraTurns]).active).toBeFalse();
    const sent = { role: 'user', content: 'Summarise', metadata: { attachments: [{ filename: 'b.pdf', content: 'B text' }] } };
    expect(latestThreadAttachment([pasted, fileAnswer, sent, fileAnswer])).toEqual({ filename: 'b.pdf', content: 'B text', active: true });
    expect(latestThreadAttachment(doraTurns)).toBeNull();
  });

  it('saves only attachment text that is not already in the message', () => {
    expect(attachmentsToSave([{ filename: 'a.pdf', content: 'text' }], 'Summarise')).toEqual([{ filename: 'a.pdf', content: 'text' }]);
    expect(attachmentsToSave([{ filename: 'a.pdf', content: 'text' }], '[Attachment: a.pdf]\ntext')).toEqual([]);
  });

  it('keeps the pasted file text out of the chat history', () => {
    const long = `Question first. [Attachment: a.pdf]\n${'x'.repeat(5000)}`;
    expect(withoutPastedDocument(long).length).toBeLessThan(300);
    expect(withoutPastedDocument('What is DORA?')).toBe('What is DORA?');
  });

  it('recognises an overview question only when it names no subject', () => {
    for (const q of ['Five main pointer', 'Five main pointer\nFive main pointer\n\n', 'summarize this document', 'What are the 5 key takeaways?', 'tldr']) {
      expect(isOverviewQuestion(q)).withContext(q).toBeTrue();
    }
    for (const q of ['Summary of our sprint', 'story points for next sprint', 'main points of the retro', 'What is DORA?', 'five']) {
      expect(isOverviewQuestion(q)).withContext(q).toBeFalse();
    }
  });

  it('never takes a question that belongs to an agent, the library or small talk', () => {
    const file = { filename: NAME, content: 'x', active: true };
    expect(threadAttachmentUse('What are our DORA metrics?', { domains: ['dora'] }, file)).toBeNull();
    expect(threadAttachmentUse('Search our uploaded documents for leave rules', { domains: ['rag'] }, file)).toBeNull();
    expect(threadAttachmentUse('thanks', { domains: [], intent_type: 'DIRECT_LLM' }, file)).toBeNull();
    expect(threadAttachmentUse('Tell me more about the second one', { domains: [], intent_type: 'CONTEXTUAL_SYNTHESIS' }, { ...file, active: false })).toBeNull();
    expect(asksDocumentLibrary('what does the document say')).toBeFalse();
  });

  it('matches a reply to one document name', () => {
    const docs = [{ filename: 'Leave Policy.pdf' }, { filename: 'On-call Policy.pdf' }];
    expect(documentsNamedBy('the leave one', docs)).toEqual([docs[0]]);
    expect(documentsNamedBy('policy', docs).length).toBe(2);
    expect(documentsNamedBy('yes', docs)).toEqual([]);
  });
});

describe('questions about a document, end to end through processQuery', () => {
  let sandbox;
  let service;
  let prompts;
  const thread = (active = true) => latestThreadAttachment(active ? [pasted, fileAnswer] : [pasted, fileAnswer, ...doraTurns]);
  const ask = (query, options = {}) => service.processQuery(query, { threadId: null, checkIntegrationAuth: false, ...options });
  const plan = (p) => sandbox.stub(service, 'routeQueryPlan').resolves({ domains: [], allow_rag: false, must_use_tools: false, confidence: 0.95, ...p });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    service = new LangGraphAgentService();
    service.initialized = true;
    service.ragEnabled = true;
    sandbox.stub(service, 'ensureLlmReadyForQuery').resolves();
    prompts = [];
    setChatModel({ invoke: async (messages) => { prompts.push(messages.map((m) => m.content).join('\n')); return { content: 'From the file.' }; } });
  });
  afterEach(() => { sandbox.restore(); resetChatModel(); });

  it('answers "Five main pointer" from the attached file without asking the router', async () => {
    const router = plan({ domains: ['rag'], allow_rag: true });
    const result = await ask('Five main pointer', { threadAttachment: thread() });
    expect(result.answer).toBe('From the file.');
    expect(prompts[0]).toContain('User simulation never claims it ran commands.');
    expect(router.called).toBeFalse();
    expect(result.meta.decision.routingPlan.intent_type).toBe('ATTACHMENT_DIRECT');
  });

  it('still sends a new topic to its agent after an attachment', async () => {
    plan({ domains: ['dora'], must_use_tools: true });
    sandbox.stub(service, 'runRequiredDomainRecovery').resolves({ answer: 'Elite', sources: [] });
    const result = await ask('What are our DORA metrics?', { threadAttachment: thread() });
    expect(result.answer).toContain('Elite');
    expect(prompts).toEqual([]);
  });

  it('after another topic, uses the library first and the chat file when nothing there is related', async () => {
    plan({ domains: ['rag'], allow_rag: true });
    const search = sandbox.stub(service, 'tryRag').resolves({ answer: 'Ten days [1].', sources: [{ pageContent: 'Ten days', metadata: {} }] });
    const found = await ask('How many leave days are allowed?', { threadAttachment: thread(false) });
    expect(found.answer).toContain('Ten days');
    expect(search.firstCall.args[2].minSimilarity).toBeGreaterThan(0.5);
    search.resolves({ answer: '', sources: [] });
    expect((await ask('How many leave days are allowed?', { threadAttachment: thread(false) })).answer).toBe('From the file.');
  });

  it('does not hide a failed document search behind the chat file', async () => {
    plan({ domains: ['rag'], allow_rag: true });
    sandbox.stub(service, 'tryRag').resolves({ answer: '', sources: [], error: 'TIMEOUT' });
    expect((await ask('How many leave days are allowed?', { threadAttachment: thread(false) })).answer).toContain('unavailable right now');
  });

  it('asks about the file by name when unsure, and saves the plan that "yes" runs', async () => {
    plan({ confidence: 0.3 });
    sandbox.stub(service, 'tryRag').resolves({ answer: '', sources: [] });
    const result = await ask('and the other thing', { threadAttachment: thread(false) });
    expect(result.answer).toContain(NAME);
    expect(result.answer).not.toContain('confidence');
    expect(result.meta.decision.selectedPath).toBe('clarification');
    expect(result.meta.decision.routingPlan.intent_type).toBe('ATTACHMENT_DIRECT');
  });

  it('with no attachment, answers an overview question from the only library document', async () => {
    plan({ domains: ['rag'], allow_rag: true });
    sandbox.stub(ragService, 'listDocuments').resolves([{ filename: 'Leave.pdf' }]);
    const search = sandbox.stub(service, 'tryRag').resolves({ answer: 'Five points [1].', sources: [{ pageContent: 'x', metadata: {} }] });
    const result = await ask('Five main pointer');
    expect(result.answer).toContain('Five points');
    expect(search.firstCall.args[2].metadataFilter).toEqual({ filename: 'Leave.pdf' });
  });

  it('asks which document when there are several, then answers from the one named', async () => {
    plan({ domains: ['rag'], allow_rag: true });
    sandbox.stub(ragService, 'listDocuments').resolves([{ filename: 'Leave.pdf' }, { filename: 'On-call.pdf' }]);
    const search = sandbox.stub(service, 'tryRag').resolves({ answer: 'Points [1].', sources: [{ pageContent: 'x', metadata: {} }] });
    const question = await ask('Five main pointer');
    expect(question.answer).toContain('Leave.pdf');
    expect(question.answer).toContain('On-call.pdf');
    expect(search.called).toBeFalse();
    const answer = await ask('the leave one', { pendingRequest: question.meta.decision.pendingRequest });
    expect(answer.answer).toContain('Points');
    expect(search.firstCall.args[0]).toContain('Five main pointer');
    expect(search.firstCall.args[2].metadataFilter).toEqual({ filename: 'Leave.pdf' });
  });

  it('saves why the model returned nothing', async () => {
    setChatModel({ invoke: async () => ({ content: '', response_metadata: { finish_reason: 'length' } }) });
    const { meta } = await ask('Five main pointer', { threadAttachment: thread() });
    expect(meta.decision.reasons).toContain('empty_llm_answer');
    expect(meta.decision.emptyAnswer.attempts.length).toBe(2);
    expect(meta.decision.emptyAnswer.attempts[0]).toEqual(jasmine.objectContaining({ finishReason: 'length', rawChars: 0 }));
  });

  it('keeps an attachment sent separately with the message, for later turns', async () => {
    const saved = [];
    const agent = { processQuery: jasmine.createSpy('processQuery').and.resolveTo({ answer: 'ok', sources: [], meta: { decision: {} } }) };
    const app = new ChatApplicationService({
      agent,
      threadRepo: { ensureThread: async () => ({ id: 'th_f', title: 'T' }) },
      messageRepo: { getThreadMessages: async () => [pasted, fileAnswer], saveMessage: async (m) => { saved.push(m); return { id: saved.length }; } },
      threadState: { getThreadFactMatrix: async () => ({}), mergeThreadState: async () => {}, buildStateDelta: () => ({}) },
      threadSummary: { getSummary: async () => ({ summary: null }), updateRollingSummary: async () => {} },
    });
    spyOn(app, 'triggerShadowEvaluation');
    await app.processChat({ message: 'Summarise', attachments: [{ filename: 'b.pdf', content: 'B text' }] });
    expect(saved[0].metadata.attachments).toEqual([{ filename: 'b.pdf', content: 'B text' }]);
    expect(saved[1].metadata.attachments).toBeUndefined();
    expect(agent.processQuery.calls.mostRecent().args[1].threadAttachment).toEqual(jasmine.objectContaining({ filename: NAME, active: true }));
  });
});
