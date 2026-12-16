import { startWorkers, stopWorkers } from '../../src/workers/runWorkers.js';
import { getCounter, resetMetrics } from '../../src/core/metrics.js';
import { config } from '../../src/config.js';

describe('Background worker runner (Temporal only, ADR-014)', () => {
  beforeEach(() => resetMetrics());
  afterEach(async () => stopWorkers());

  it('starts only the Temporal worker: no interval workers run in the process', async () => {
    const worker = { shutdown: jasmine.createSpy('shutdown') };
    const started = await startWorkers({ startTemporal: async () => worker });
    expect(started).toEqual(['temporal']);
  });

  it('counts the failure and starts nothing else when Temporal is unavailable', async () => {
    const started = await startWorkers({ startTemporal: async () => null });
    expect(started).toEqual([]);
    expect(getCounter('worker_start_failed_total', { worker: 'temporal' })).toBe(1);
  });

  it('counts a Temporal worker that throws on start', async () => {
    const started = await startWorkers({ startTemporal: async () => { throw new Error('boom'); } });
    expect(started).toEqual([]);
    expect(getCounter('worker_start_failed_total', { worker: 'temporal' })).toBe(1);
  });

  it('shuts the Temporal worker down on stop', async () => {
    const worker = { shutdown: jasmine.createSpy('shutdown') };
    await startWorkers({ startTemporal: async () => worker });
    await stopWorkers();
    expect(worker.shutdown).toHaveBeenCalled();
  });

  it('defaults to running workers in the API process (WORKERS_IN_PROCESS)', () => {
    expect(config.workers.inProcess).toBeTrue();
  });
});
