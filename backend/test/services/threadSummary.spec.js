import { ThreadSummaryService, ACTIVE_WINDOW_MESSAGES, SUMMARY_BATCH_MESSAGES } from '../../src/services/threadSummary.js';

function thread(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: i % 2 === 0 ? `question ${i + 1}` : `answer ${i + 1} <details><summary>x</summary>hidden table</details>`,
  }));
}

function summaryDb(initial = { summary: null, summarizedThroughId: null }) {
  return {
    state: { ...initial },
    getThreadSummary: jasmine.createSpy('getThreadSummary').and.callFake(async function () { return { ...this.state }; }),
    saveThreadSummary: jasmine.createSpy('saveThreadSummary').and.callFake(async function (_id, summary, throughId, expected) {
      if (this.state.summarizedThroughId !== expected) return false;
      this.state = { summary, summarizedThroughId: throughId };
      return true;
    }),
  };
}

describe('ThreadSummaryService', () => {
  it('waits until a batch of messages has left the active window', async () => {
    const db = summaryDb();
    const llm = jasmine.createSpy('llm');
    const service = new ThreadSummaryService({ db, llm });

    const result = await service.updateRollingSummary('th_1', thread(ACTIVE_WINDOW_MESSAGES + SUMMARY_BATCH_MESSAGES - 1));

    expect(result).toBeNull();
    expect(llm).not.toHaveBeenCalled();
  });

  it('folds the messages outside the window into the summary with the local summarize task', async () => {
    const db = summaryDb();
    const llm = jasmine.createSpy('llm').and.resolveTo({ content: 'Discussed Alex Chen growth plan.' });
    const service = new ThreadSummaryService({ db, llm });
    const messages = thread(ACTIVE_WINDOW_MESSAGES + SUMMARY_BATCH_MESSAGES);

    const result = await service.updateRollingSummary('th_1', messages);

    expect(result).toEqual({ summary: 'Discussed Alex Chen growth plan.', summarizedThroughId: SUMMARY_BATCH_MESSAGES });
    const call = llm.calls.mostRecent().args[0];
    expect(call.task).toBe('summarize');
    expect(call.messages[1].content).toContain('question 1');
    expect(call.messages[1].content).not.toContain(`question ${SUMMARY_BATCH_MESSAGES + 1}`); // still in the window
    expect(call.messages[1].content).not.toContain('hidden table');
    expect(db.saveThreadSummary).toHaveBeenCalledWith('th_1', 'Discussed Alex Chen growth plan.', SUMMARY_BATCH_MESSAGES, null);
  });

  it('only sends messages after the ones already summarised, with the current summary', async () => {
    const db = summaryDb({ summary: 'Earlier: sprint 42 planning.', summarizedThroughId: 4 });
    const llm = jasmine.createSpy('llm').and.resolveTo({ content: 'Updated.' });
    const service = new ThreadSummaryService({ db, llm });

    await service.updateRollingSummary('th_1', thread(ACTIVE_WINDOW_MESSAGES + 4 + SUMMARY_BATCH_MESSAGES));

    const prompt = llm.calls.mostRecent().args[0].messages[1].content;
    expect(prompt).toContain('Earlier: sprint 42 planning.');
    expect(prompt).not.toContain('question 3');
    expect(prompt).toContain('question 5');
    expect(db.saveThreadSummary.calls.mostRecent().args[3]).toBe(4);
  });

  it('writes nothing when another instance summarised first, or the model returns nothing', async () => {
    const raced = summaryDb();
    raced.saveThreadSummary.and.resolveTo(false);
    const messages = thread(ACTIVE_WINDOW_MESSAGES + SUMMARY_BATCH_MESSAGES);
    expect(await new ThreadSummaryService({ db: raced, llm: async () => ({ content: 'x' }) }).updateRollingSummary('th_1', messages)).toBeNull();

    const empty = summaryDb();
    expect(await new ThreadSummaryService({ db: empty, llm: async () => ({ content: '  ' }) }).updateRollingSummary('th_1', messages)).toBeNull();
    expect(empty.saveThreadSummary).not.toHaveBeenCalled();
  });

  it('lets a model failure reach the caller (run in background(), which logs it)', async () => {
    const service = new ThreadSummaryService({ db: summaryDb(), llm: async () => { throw new Error('LLM_UNAVAILABLE'); } });
    await expectAsync(service.updateRollingSummary('th_1', thread(ACTIVE_WINDOW_MESSAGES + SUMMARY_BATCH_MESSAGES))).toBeRejectedWithError('LLM_UNAVAILABLE');
  });
});
