import teamSyncWorker from '../../src/workers/teamSyncWorker.js';
import sessionCleanupWorker from '../../src/services/SessionCleanupWorker.js';
import memoryMaintenanceWorker from '../../src/workers/memoryMaintenanceWorker.js';
import { startWorkers, stopWorkers } from '../../src/workers/runWorkers.js';
import { getCounter, resetMetrics } from '../../src/core/metrics.js';
import { config } from '../../src/config.js';

describe('Background worker runner', () => {
  beforeEach(() => resetMetrics());
  afterEach(async () => stopWorkers());

  it('starts the remaining workers when one fails, and counts the failure', async () => {
    spyOn(teamSyncWorker, 'start').and.throwError('boom');
    spyOn(sessionCleanupWorker, 'start');
    spyOn(memoryMaintenanceWorker, 'start');
    const started = await startWorkers({ temporal: false });
    expect(started).toEqual(['sessionCleanup', 'memoryMaintenance']);
    expect(getCounter('worker_start_failed_total', { worker: 'teamSync' })).toBe(1);
  });

  it('stops every worker', async () => {
    spyOn(teamSyncWorker, 'stop');
    spyOn(sessionCleanupWorker, 'stop');
    spyOn(memoryMaintenanceWorker, 'stop');
    await stopWorkers();
    expect(teamSyncWorker.stop).toHaveBeenCalled();
    expect(sessionCleanupWorker.stop).toHaveBeenCalled();
    expect(memoryMaintenanceWorker.stop).toHaveBeenCalled();
  });

  it('defaults to running workers in the API process (WORKERS_IN_PROCESS)', () => {
    expect(config.workers.inProcess).toBeTrue();
  });
});
