import {
  EpisodicMemoryService,
  rankMemories,
  formatMemoriesForPrompt,
  MIN_VECTOR_SIMILARITY,
  MEMORY_VECTOR_DIMENSIONS,
  STRONG_MATCH_SIMILARITY,
  formatRememberedNotes,
} from '../../src/services/episodicMemory.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();
const memory = (id, extra = {}) => ({ id, kind: 'fact', subjectType: 'general', subjectId: null, content: `memory ${id}`, createdAt: daysAgo(1), ...extra });
const vector = () => Array.from({ length: MEMORY_VECTOR_DIMENSIONS }, () => 0.01);

function fakeDb() {
  return {
    searchMemoriesByVector: jasmine.createSpy('searchMemoriesByVector').and.resolveTo([]),
    searchMemoriesByText: jasmine.createSpy('searchMemoriesByText').and.resolveTo([]),
    insertMemory: jasmine.createSpy('insertMemory').and.callFake(async (m) => ({ id: 100, ...m })),
    supersedeMemory: jasmine.createSpy('supersedeMemory').and.callFake(async (_id, m) => ({ id: 101, ...m })),
    invalidateMemory: jasmine.createSpy('invalidateMemory').and.resolveTo(true),
  };
}
const embedderOk = () => ({
  embedTexts: jasmine.createSpy('embedTexts').and.callFake(async (texts) => ({ model: 'nomic-embed-text', dimensions: MEMORY_VECTOR_DIMENSIONS, embeddings: texts.map(vector) })),
});
const embedderDown = () => ({ embedTexts: jasmine.createSpy('embedTexts').and.rejectWith(new Error('ECONNREFUSED')) });
const identity = { resolveMember: async (name) => (/alex/i.test(name) ? { id: 'mem_alex', displayName: 'Alex Chen' } : null) };
const llmReturning = (operations) => jasmine.createSpy('llm').and.resolveTo({ value: { operations } });
const op = (extra) => ({ op: 'add', target_id: null, kind: 'fact', subject_type: 'general', subject_name: null, content: 'A durable fact', ...extra });

describe('Episodic memory', () => {
  describe('rankMemories', () => {
    it('fuses vector and keyword hits so a memory found by both ranks first', () => {
      const ranked = rankMemories({
        vectorHits: [memory(1, { score: 0.9 }), memory(2, { score: 0.8 })],
        textHits: [memory(2), memory(3)],
        now: NOW,
      });
      expect(ranked.map((m) => m.id)).toEqual([2, 1, 3]);
    });

    it('ignores vector hits below the similarity floor', () => {
      const ranked = rankMemories({ vectorHits: [memory(1, { score: MIN_VECTOR_SIMILARITY - 0.01 })], textHits: [], now: NOW });
      expect(ranked).toEqual([]);
    });

    it('boosts the engineer in focus and prefers recent memories', () => {
      const ranked = rankMemories({
        textHits: [memory(1, { createdAt: daysAgo(400) }), memory(2, { subjectType: 'engineer', subjectId: 'mem_bo' }), memory(3, { subjectType: 'engineer', subjectId: 'mem_alex' })],
        focusEngineerId: 'mem_alex',
        now: NOW,
      });
      expect(ranked.map((m) => m.id)).toEqual([3, 2, 1]);
    });
  });

  it('keeps the vector similarity of each ranked memory, null for keyword-only hits', () => {
    const ranked = rankMemories({ vectorHits: [memory(1, { score: 0.9 })], textHits: [memory(1), memory(2)], now: NOW });
    expect(ranked.map((m) => [m.id, m.similarity])).toEqual([[1, 0.9], [2, null]]);
  });

  it('shows the user only strong matches as remembered notes, best first', () => {
    const notes = formatRememberedNotes([
      memory(1, { content: 'Weak but related', similarity: STRONG_MATCH_SIMILARITY - 0.01 }),
      memory(2, { content: 'Keyword only', similarity: null }),
      memory(3, { content: 'Platform moves to weekly releases in March', similarity: 0.9, createdAt: '2026-12-01T10:00:00Z' }),
      memory(4, { content: 'Close match', similarity: STRONG_MATCH_SIMILARITY, createdAt: '2026-12-02T10:00:00Z' }),
    ]);
    expect(notes).toBe('**From your earlier notes** (what you told me before, not live data):\n'
      + '- 2026-12-01: Platform moves to weekly releases in March\n- 2026-12-02: Close match');
    expect(formatRememberedNotes([memory(2, { similarity: null })])).toBe('');
  });

  it('formats memories with their date, kind and subject, and nothing when empty', () => {
    const text = formatMemoriesForPrompt([memory(1, { kind: 'decision', subjectType: 'team', subjectId: 'platform', content: 'Platform moves to weekly releases', createdAt: '2026-12-01T10:00:00Z' })]);
    expect(text).toContain('[System Memory: Long-term]');
    expect(text).toContain('- (2026-12-01, decision, team platform) Platform moves to weekly releases');
    expect(formatMemoriesForPrompt([])).toBe('');
  });

  describe('retrieve', () => {
    it('searches by vector with the embedding model and by keywords', async () => {
      const db = fakeDb();
      db.searchMemoriesByVector.and.resolveTo([memory(1, { score: 0.9 })]);
      db.searchMemoriesByText.and.resolveTo([memory(2)]);
      const service = new EpisodicMemoryService({ db, embedder: embedderOk() });

      const found = await service.retrieve({ query: 'What did I say about Alex growth?' });

      expect(db.searchMemoriesByVector.calls.mostRecent().args[1]).toBe('nomic-embed-text');
      expect(found.map((m) => m.id).sort()).toEqual([1, 2]);
    });

    it('falls back to keyword search when embeddings are unavailable', async () => {
      const db = fakeDb();
      db.searchMemoriesByText.and.resolveTo([memory(2)]);
      const found = await new EpisodicMemoryService({ db, embedder: embedderDown() }).retrieve({ query: 'Alex growth plan' });

      expect(db.searchMemoriesByVector).not.toHaveBeenCalled();
      expect(found.map((m) => m.id)).toEqual([2]);
    });

    it('skips vector search when the embedding model has another vector size', async () => {
      const db = fakeDb();
      const embedder = { embedTexts: async () => ({ model: 'mxbai-embed-large', dimensions: 1024, embeddings: [[0.1]] }) };
      await new EpisodicMemoryService({ db, embedder }).retrieve({ query: 'Alex growth plan' });
      expect(db.searchMemoriesByVector).not.toHaveBeenCalled();
      expect(db.searchMemoriesByText).toHaveBeenCalled();
    });

    it('returns nothing for an empty query without searching', async () => {
      const db = fakeDb();
      expect(await new EpisodicMemoryService({ db, embedder: embedderOk() }).retrieve({ query: ' ' })).toEqual([]);
      expect(db.searchMemoriesByText).not.toHaveBeenCalled();
    });
  });

  describe('rememberTurn', () => {
    const turn = { threadId: 'th_1', userMessageId: 7, query: 'Alex told me he wants to lead the payments API redesign next quarter', answer: 'Noted.' };

    it('does not call the model for a short follow-up', async () => {
      const llm = jasmine.createSpy('llm');
      const result = await new EpisodicMemoryService({ db: fakeDb(), embedder: embedderOk(), llm, identity }).rememberTurn({ ...turn, query: 'Check for @logsv' });
      expect(result).toBeNull();
      expect(llm).not.toHaveBeenCalled();
    });

    it('adds a memory about a roster engineer, with its vector and source', async () => {
      const db = fakeDb();
      const llm = llmReturning([op({ subject_type: 'engineer', subject_name: 'Alex', content: 'Alex wants to lead the payments API redesign' })]);
      const service = new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity });

      const result = await service.rememberTurn(turn);

      expect(result).toEqual({ added: 1, updated: 0, invalidated: 0, rejected: 0 });
      expect(llm.calls.mostRecent().args[0].task).toBe('summarize');
      expect(llm.calls.mostRecent().args[0].messages[1].content).toContain(turn.query);
      const saved = db.insertMemory.calls.mostRecent().args[0];
      expect(saved).toEqual(jasmine.objectContaining({
        kind: 'fact', subjectType: 'engineer', subjectId: 'mem_alex', content: 'Alex wants to lead the payments API redesign',
        embeddingModel: 'nomic-embed-text', sourceThreadId: 'th_1', sourceMessageId: 7,
      }));
      expect(saved.embedding.length).toBe(MEMORY_VECTOR_DIMENSIONS);
    });

    it('supersedes or invalidates only memories it was shown, and keeps figures out', async () => {
      const db = fakeDb();
      db.searchMemoriesByText.and.resolveTo([memory(12, { subjectType: 'engineer', subjectId: 'mem_alex', content: 'Alex wants to lead payments' })]);
      const llm = llmReturning([
        op({ op: 'update', target_id: 12, subject_type: 'engineer', subject_name: 'Alex Chen', content: 'Alex now wants to lead the auth rewrite' }),
        op({ op: 'invalidate', target_id: 99 }),
        op({ content: 'Review latency is 13.5 hours' }),
        op({ op: 'invalidate', target_id: 12 }),
      ]);

      const result = await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity })
        .rememberTurn({ ...turn, focusEngineer: { id: 'mem_alex', name: 'Alex Chen' } });

      expect(db.searchMemoriesByText).toHaveBeenCalledWith(turn.query, 20);
      expect(llm.calls.mostRecent().args[0].messages[1].content).toContain('[id 12] (engineer mem_alex) Alex wants to lead payments');
      expect(db.supersedeMemory).toHaveBeenCalledWith(12, jasmine.objectContaining({ content: 'Alex now wants to lead the auth rewrite' }));
      expect(db.invalidateMemory).toHaveBeenCalledOnceWith(12);
      expect(db.insertMemory).not.toHaveBeenCalled();
      expect(result).toEqual({ added: 0, updated: 1, invalidated: 1, rejected: 2 });
    });

    it('treats an update of a memory it was not shown as a new memory', async () => {
      const db = fakeDb();
      const llm = llmReturning([op({ op: 'update', target_id: 1, kind: 'decision', subject_type: 'team', subject_name: 'platform team', content: 'The platform team moves to weekly releases in February' })]);
      const result = await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity }).rememberTurn(turn);
      expect(llm.calls.mostRecent().args[0].messages[1].content).toContain("Existing memories:\n(none: use only 'add')");
      expect(db.supersedeMemory).not.toHaveBeenCalled();
      expect(db.insertMemory.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ subjectType: 'team', subjectId: 'platform', kind: 'decision' }));
      expect(result).toEqual({ added: 1, updated: 0, invalidated: 0, rejected: 0 });
    });

    it('skips an update that does not change the memory', async () => {
      const db = fakeDb();
      db.searchMemoriesByText.and.resolveTo([memory(12, { content: 'Alex wants to lead payments' })]);
      const llm = llmReturning([op({ op: 'update', target_id: 12, content: ' alex wants to lead payments ' })]);
      const result = await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity }).rememberTurn(turn);
      expect(db.supersedeMemory).not.toHaveBeenCalled();
      expect(result.rejected).toBe(1);
    });

    it("stores the user's own preference as general, even with an engineer in focus", async () => {
      const db = fakeDb();
      const llm = llmReturning([op({ kind: 'preference', subject_type: 'engineer', subject_name: null, content: 'The user prefers short 1-on-1 notes' })]);
      await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity }).rememberTurn({ ...turn, focusEngineer: { id: 'mem_alex', name: 'Alex Chen' } });
      expect(db.insertMemory.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ kind: 'preference', subjectType: 'general', subjectId: null }));
    });

    it('stores an engineer who is not on the roster as a general memory', async () => {
      const db = fakeDb();
      const llm = llmReturning([op({ subject_type: 'engineer', subject_name: 'Morgan', content: 'Morgan joins the platform team in January' })]);
      await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity }).rememberTurn(turn);
      expect(db.insertMemory.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ subjectType: 'general', subjectId: null }));
    });

    it('stores a team memory under the normalised team name', async () => {
      const db = fakeDb();
      const llm = llmReturning([
        op({ kind: 'decision', subject_type: 'team', subject_name: 'Platform', content: 'Platform team moves to weekly releases' }),
        op({ kind: 'decision', subject_type: 'team', subject_name: 'the Platform team', content: 'Platform team owns the release train' }),
      ]);
      await new EpisodicMemoryService({ db, embedder: embedderOk(), llm, identity }).rememberTurn(turn);
      expect(db.insertMemory.calls.all().map((c) => [c.args[0].subjectType, c.args[0].subjectId])).toEqual([['team', 'platform'], ['team', 'platform']]);
      expect(db.insertMemory.calls.mostRecent().args[0].kind).toBe('decision');
    });

    it('stores the memory without a vector when embeddings are unavailable', async () => {
      const db = fakeDb();
      await new EpisodicMemoryService({ db, embedder: embedderDown(), llm: llmReturning([op({})]), identity }).rememberTurn(turn);
      expect(db.insertMemory.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ embedding: null, embeddingModel: null }));
    });

    it('lets a model failure reach the caller (run in background(), which logs it)', async () => {
      const llm = jasmine.createSpy('llm').and.rejectWith(new Error('LLM_UNAVAILABLE'));
      await expectAsync(new EpisodicMemoryService({ db: fakeDb(), embedder: embedderOk(), llm, identity }).rememberTurn(turn)).toBeRejectedWithError('LLM_UNAVAILABLE');
    });
  });
});
