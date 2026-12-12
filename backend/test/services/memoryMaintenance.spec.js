import { MemoryMaintenanceService } from '../../src/services/memoryMaintenance.js';
import { MemoryMaintenanceWorker } from '../../src/workers/memoryMaintenanceWorker.js';
import { MEMORY_VECTOR_DIMENSIONS } from '../../src/services/episodicMemory.js';

const row = (id) => ({ id, content: `memory ${id}` });
const vec = () => Array.from({ length: MEMORY_VECTOR_DIMENSIONS }, () => 0.01);

function fakeDb(batches) {
  const queue = [...batches];
  return {
    listMemoriesNeedingEmbedding: jasmine.createSpy('listMemoriesNeedingEmbedding').and.callFake(async () => queue.shift() || []),
    setMemoryEmbedding: jasmine.createSpy('setMemoryEmbedding').and.resolveTo(true),
    getMemoryStats: jasmine.createSpy('getMemoryStats').and.resolveTo({ active: 3, inactive: 0, needsEmbedding: 0 }),
    purgeExpiredMemories: jasmine.createSpy('purgeExpiredMemories').and.resolveTo({ expired: 2, history: 1 }),
  };
}
const embedder = (model = 'nomic-embed-text', dimensions = MEMORY_VECTOR_DIMENSIONS) => ({
  embedTexts: jasmine.createSpy('embedTexts').and.callFake(async (texts) => ({ model, dimensions, embeddings: texts.map(vec) })),
});

describe('Memory maintenance', () => {
  it('re-embeds memories without a current vector, batch by batch', async () => {
    const full = Array.from({ length: 32 }, (_, i) => row(i + 1));
    const db = fakeDb([full, [row(40)]]);
    const service = new MemoryMaintenanceService({ db, embedder: embedder(), embeddingModel: 'nomic-embed-text' });

    const result = await service.reembedStale();

    expect(db.listMemoriesNeedingEmbedding).toHaveBeenCalledWith('nomic-embed-text', 32);
    expect(db.setMemoryEmbedding).toHaveBeenCalledTimes(33);
    expect(db.setMemoryEmbedding.calls.mostRecent().args.slice(0, 2)).toEqual([40, 'memory 40']);
    expect(db.setMemoryEmbedding.calls.mostRecent().args[3]).toBe('nomic-embed-text');
    expect(result).toEqual({ reembedded: 33, remaining: 0, model: 'nomic-embed-text' });
  });

  it('follows the model the Python service actually serves', async () => {
    const db = fakeDb([[row(1)]]);
    const service = new MemoryMaintenanceService({ db, embedder: embedder('mxbai-768'), embeddingModel: 'nomic-embed-text' });
    const result = await service.reembedStale();
    expect(db.setMemoryEmbedding.calls.mostRecent().args[3]).toBe('mxbai-768');
    expect(db.getMemoryStats).toHaveBeenCalledWith('mxbai-768');
    expect(result.model).toBe('mxbai-768');
  });

  it('refuses vectors of another size and stores none', async () => {
    const db = fakeDb([[row(1)]]);
    const service = new MemoryMaintenanceService({ db, embedder: embedder('big', 1024), embeddingModel: 'big' });
    await expectAsync(service.reembedStale()).toBeRejectedWithError(/1024 dimensions/);
    expect(db.setMemoryEmbedding).not.toHaveBeenCalled();
  });

  it('applies retention with the configured windows, and reports a re-embedding failure', async () => {
    const db = fakeDb([[row(1)]]);
    const down = { embedTexts: async () => { throw new Error('ECONNREFUSED'); } };
    const service = new MemoryMaintenanceService({ db, embedder: down, cfg: { retentionDays: 90, historyDays: 7 }, embeddingModel: 'nomic-embed-text' });

    const result = await service.runMaintenance();

    expect(db.purgeExpiredMemories).toHaveBeenCalledWith({ retentionDays: 90, historyDays: 7 });
    expect(result).toEqual({ purged: { expired: 2, history: 1 }, embedding: { error: 'ECONNREFUSED' } });
  });

  it('skips a run while another is in progress', async () => {
    const service = new MemoryMaintenanceService({ db: fakeDb([]), embedder: embedder(), embeddingModel: 'nomic-embed-text' });
    service.isRunning = true;
    expect(await service.runMaintenance()).toEqual({ skipped: true });
  });

  it('worker runs maintenance after its first delay and logs a failure instead of throwing', async () => {
    jasmine.clock().install();
    try {
      const service = { runMaintenance: jasmine.createSpy('runMaintenance').and.rejectWith(new Error('db down')) };
      const worker = new MemoryMaintenanceWorker({ service, firstRunDelayMs: 1000, intervalMs: 5000 });
      worker.start();
      jasmine.clock().tick(999);
      expect(service.runMaintenance).not.toHaveBeenCalled();
      jasmine.clock().tick(1);
      expect(service.runMaintenance).toHaveBeenCalledTimes(1);
      jasmine.clock().tick(5000);
      expect(service.runMaintenance).toHaveBeenCalledTimes(2);
      worker.stop();
      jasmine.clock().tick(10000);
      expect(service.runMaintenance).toHaveBeenCalledTimes(2);
      expect(await worker.run()).toEqual({ error: 'db down' });
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
