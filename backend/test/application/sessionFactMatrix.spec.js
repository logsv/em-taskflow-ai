import { SessionFactMatrixService, THREAD_STATE_VERSION } from '../../src/services/sessionFactMatrix.js';

/** A db double that merges like chat.js mergeThreadContextMatrix (same version: merge keys; else replace). */
function memoryDb() {
  return {
    store: new Map(),
    async getThreadContextMatrix(threadId) {
      return this.store.get(threadId) || null;
    },
    async mergeThreadContextMatrix(threadId, delta) {
      const current = this.store.get(threadId) || {};
      const merged = current.version === delta.version ? { ...current, ...delta } : { ...delta };
      this.store.set(threadId, merged);
      return merged;
    },
  };
}

const PEOPLE_DECISION = {
  routingPlan: { domains: ['people'] },
  capabilities: ['people_growth'],
  focusEngineer: { id: 'mem_alex_c', name: 'Alex Chen' },
};

describe('Thread state (typed fact matrix)', () => {
  let db;
  let service;

  beforeEach(() => {
    db = memoryDb();
    service = new SessionFactMatrixService({ db });
  });

  describe('buildStateDelta', () => {
    it('records the routed domains, capabilities, resolved engineer and question', () => {
      const delta = service.buildStateDelta({ query: '  How is   Alex progressing?  ', decision: PEOPLE_DECISION });

      expect(delta.version).toBe(THREAD_STATE_VERSION);
      expect(delta.domains).toEqual(['people']);
      expect(delta.capabilities).toEqual(['people_growth']);
      expect(delta.engineer).toEqual({ id: 'mem_alex_c', name: 'Alex Chen' });
      expect(delta.lastQuestion).toBe('How is Alex progressing?');
    });

    it('leaves the engineer out when the roster resolved no one, so the previous one is kept', async () => {
      await service.mergeThreadState('th_1', service.buildStateDelta({ query: 'Alex growth', decision: PEOPLE_DECISION }));
      const dora = service.buildStateDelta({ query: 'Show DORA metrics', decision: { routingPlan: { domains: ['dora'] }, capabilities: ['delivery_health'] } });

      expect(dora.engineer).toBeUndefined();
      const merged = await service.mergeThreadState('th_1', dora);
      expect(merged.engineer).toEqual({ id: 'mem_alex_c', name: 'Alex Chen' });
      expect(merged.domains).toEqual(['dora']);
    });

    it('never stores figures from the answer, only references', () => {
      const delta = service.buildStateDelta({ query: 'DORA for logsv/em-taskflow-ai', decision: { routingPlan: { domains: ['dora'] } } });
      expect(Object.keys(delta).sort()).toEqual(['capabilities', 'domains', 'lastQuestion', 'updatedAt', 'version']);
    });

    it('handles a missing decision and query without throwing', () => {
      const delta = service.buildStateDelta({});
      expect(delta.domains).toEqual([]);
      expect(delta.lastQuestion).toBe('');
    });
  });

  describe('formatMatrixAsSystemPrompt', () => {
    it('formats the engineer in focus, last topic and last question', () => {
      const text = service.formatMatrixAsSystemPrompt(service.buildStateDelta({ query: 'How is Alex progressing?', decision: PEOPLE_DECISION }));
      expect(text).toContain('[System Memory: Thread State]');
      expect(text).toContain('Engineer in focus: Alex Chen (mem_alex_c)');
      expect(text).toContain('Last topic: people');
      expect(text).toContain('Last question: How is Alex progressing?');
    });

    it('returns an empty string for no state or a state from an older version', () => {
      expect(service.formatMatrixAsSystemPrompt({})).toBe('');
      expect(service.formatMatrixAsSystemPrompt(null)).toBe('');
      expect(service.formatMatrixAsSystemPrompt({ repository: 'org/repo', dora: { tier: 'HIGH' } })).toBe('');
    });
  });

  describe('storage', () => {
    it('reads back what was merged', async () => {
      const delta = service.buildStateDelta({ query: 'q', decision: PEOPLE_DECISION });
      await service.mergeThreadState('th_1', delta);
      expect(await service.getThreadFactMatrix('th_1')).toEqual(delta);
    });

    it('treats a stored v1 matrix (metrics parsed from answers) as no state, and replaces it on write', async () => {
      db.store.set('th_old', { repository: 'org/repo', dora: { deploymentFrequency: '3 deploys/week' } });
      expect(await service.getThreadFactMatrix('th_old')).toEqual({});

      const merged = await service.mergeThreadState('th_old', service.buildStateDelta({ query: 'q', decision: PEOPLE_DECISION }));
      expect(merged.dora).toBeUndefined();
      expect(merged.repository).toBeUndefined();
    });

    it('rejects a delta that is not a valid thread state', async () => {
      await expectAsync(service.mergeThreadState('th_1', { version: 2, domains: 'people' })).toBeRejected();
    });

    it('returns an empty state, without throwing, when the database read fails', async () => {
      const failing = new SessionFactMatrixService({
        db: { async getThreadContextMatrix() { throw new Error('Postgres connection failed'); } },
      });
      await expectAsync(failing.getThreadFactMatrix('th_x')).toBeResolvedTo({});
    });

    it('sees a state another API instance saved after this one first read it', async () => {
      const instanceA = new SessionFactMatrixService({ db });
      const instanceB = new SessionFactMatrixService({ db });

      await instanceA.mergeThreadState('th_2', instanceA.buildStateDelta({ query: 'first', decision: {} }));
      expect((await instanceA.getThreadFactMatrix('th_2')).lastQuestion).toBe('first');

      await instanceB.mergeThreadState('th_2', instanceB.buildStateDelta({ query: 'second', decision: {} }));

      expect((await instanceA.getThreadFactMatrix('th_2')).lastQuestion).toBe('second');
    });
  });
});
