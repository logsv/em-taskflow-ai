/**
 * Runs episodic memory retention and re-embedding (services/memoryMaintenance.js) shortly after
 * start and then every 6 hours.
 */
import memoryMaintenanceService from '../services/memoryMaintenance.js';
import { warn } from '../utils/logger.js';

const FIRST_RUN_DELAY_MS = 60 * 1000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;

export class MemoryMaintenanceWorker {
  constructor({ service = memoryMaintenanceService, intervalMs = INTERVAL_MS, firstRunDelayMs = FIRST_RUN_DELAY_MS } = {}) {
    this.service = service;
    this.intervalMs = intervalMs;
    this.firstRunDelayMs = firstRunDelayMs;
    this.timer = null;
    this.firstRun = null;
  }

  run() {
    return this.service.runMaintenance().catch((err) => {
      warn({ module: 'memoryMaintenanceWorker', err: err.message }, 'Memory maintenance failed');
      return { error: err.message };
    });
  }

  start() {
    this.stop();
    this.firstRun = setTimeout(() => this.run(), this.firstRunDelayMs);
    this.firstRun.unref?.();
    this.timer = setInterval(() => this.run(), this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
    this.firstRun = null;
    this.timer = null;
  }
}

const memoryMaintenanceWorker = new MemoryMaintenanceWorker();
export default memoryMaintenanceWorker;
