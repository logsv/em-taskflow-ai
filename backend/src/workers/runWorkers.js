/**
 * Background work runs only on Temporal (ADR-014): this starts the Node Temporal worker
 * (team-sync-queue), which registers the schedules (audit, team sync, session cleanup).
 * Started either inside the API process (WORKERS_IN_PROCESS=true, the local default) or in a
 * separate process via src/worker.js, so a crashing or busy worker cannot take the API down.
 */
import { incCounter } from '../core/metrics.js';
import { info, warn } from '../utils/logger.js';
import { swallow } from '../core/safe.js';

let temporalWorker = null;

/**
 * Start the Temporal worker. Without Temporal no background job runs, and that is logged and
 * counted: there is no in-process fallback.
 * @param {{ temporal?: boolean, startTemporal?: Function }} [opts] `startTemporal` is a test seam
 */
export async function startWorkers({ temporal = true, startTemporal } = {}) {
  const started = [];
  if (temporal) {
    try {
      const start = startTemporal || (await import('../temporal/worker.js')).startTemporalNodeWorker;
      temporalWorker = await start();
      if (temporalWorker) started.push('temporal');
      else incCounter('worker_start_failed_total', { worker: 'temporal' }, 1, 'Background workers that failed to start');
    } catch (err) {
      incCounter('worker_start_failed_total', { worker: 'temporal' }, 1, 'Background workers that failed to start');
      warn({ module: 'workers', worker: 'temporal', err: err.message }, 'Temporal worker failed to start');
    }
  }
  info({ module: 'workers', started }, `Background workers started: ${started.join(', ') || 'none'}`);
  return started;
}

export async function stopWorkers() {
  if (temporalWorker && typeof temporalWorker.shutdown === 'function') {
    await Promise.resolve(temporalWorker.shutdown()).catch(swallow('workers.temporalShutdown'));
  }
  temporalWorker = null;
}
