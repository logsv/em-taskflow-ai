import databaseService from '../db/postgres.js';
import pythonAIServiceClient from '../pythonAi/client.js';
import { getMemoryConfig, getRagConfig } from '../config.js';
import { MEMORY_VECTOR_DIMENSIONS } from './episodicMemory.js';
import { info, warn } from '../utils/logger.js';

/**
 * Episodic memory upkeep (ADR-014): retention and re-embedding. Run by
 * workers/memoryMaintenanceWorker.js and on demand from Admin → Chat Memory.
 */

const BATCH_SIZE = 32; // the embeddings endpoint's batch limit
const MAX_BATCHES_PER_RUN = 10;

export class MemoryMaintenanceService {
  constructor({ db = databaseService, embedder = pythonAIServiceClient, cfg = null, embeddingModel = null } = {}) {
    this.db = db;
    this.embedder = embedder;
    this.cfg = cfg;
    this.embeddingModel = embeddingModel;
    this.isRunning = false;
  }

  getRetention() {
    const memory = this.cfg || getMemoryConfig() || {};
    return { retentionDays: memory.retentionDays ?? 365, historyDays: memory.historyDays ?? 30 };
  }

  /** The model new memories are embedded with (the Python service's RAG_EMBEDDING_MODEL). */
  getEmbeddingModel() {
    return this.embeddingModel || getRagConfig()?.embeddingModel;
  }

  /**
   * Give every active memory a vector from the current embedding model: rows stored while
   * embeddings were down, and rows embedded by a previous model (invisible to vector search).
   * Throws when the embedding service fails; rows done before that keep their new vectors.
   * @returns {Promise<{reembedded: number, remaining: number, model: string}>}
   */
  async reembedStale({ maxBatches = MAX_BATCHES_PER_RUN } = {}) {
    let model = this.getEmbeddingModel();
    let reembedded = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const rows = await this.db.listMemoriesNeedingEmbedding(model, BATCH_SIZE);
      if (rows.length === 0) break;
      const result = await this.embedder.embedTexts(rows.map((r) => r.content));
      if (result.dimensions !== MEMORY_VECTOR_DIMENSIONS) {
        throw new Error(`Embedding model ${result.model} has ${result.dimensions} dimensions; memory vectors need ${MEMORY_VECTOR_DIMENSIONS}`);
      }
      if (result.model !== model) {
        // The Python service is configured with another model than this API: follow the service,
        // which embeds the queries too.
        warn({ module: 'memoryMaintenance', configured: model, served: result.model }, 'Embedding model differs from RAG_EMBEDDING_MODEL; using the served one');
        model = result.model;
        this.embeddingModel = model;
      }
      for (const [i, row] of rows.entries()) {
        if (await this.db.setMemoryEmbedding(row.id, row.content, result.embeddings[i], result.model)) reembedded += 1;
      }
      if (rows.length < BATCH_SIZE) break;
    }
    const { needsEmbedding } = await this.db.getMemoryStats(model);
    return { reembedded, remaining: needsEmbedding, model };
  }

  /** Delete expired memories and old superseded versions. */
  async applyRetention() {
    return this.db.purgeExpiredMemories(this.getRetention());
  }

  /**
   * Retention, then re-embedding. A re-embedding failure is reported in the result, not thrown,
   * so retention still counts as done.
   */
  async runMaintenance() {
    if (this.isRunning) return { skipped: true };
    this.isRunning = true;
    try {
      const purged = await this.applyRetention();
      let embedding;
      try {
        embedding = await this.reembedStale();
      } catch (err) {
        warn({ module: 'memoryMaintenance', err: err.message }, 'Memory re-embedding failed; will retry next run');
        embedding = { error: err.message };
      }
      info({ module: 'memoryMaintenance', purged, embedding }, 'Memory maintenance finished');
      return { purged, embedding };
    } finally {
      this.isRunning = false;
    }
  }
}

const memoryMaintenanceService = new MemoryMaintenanceService();
export default memoryMaintenanceService;
