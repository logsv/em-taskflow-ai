/**
 * Admin: episodic chat memory (ADR-014). List, correct and delete what the assistant remembers,
 * and run retention and re-embedding now.
 */
import express from 'express';
import databaseService from '../../db/postgres.js';
import pythonAIServiceClient from '../../pythonAi/client.js';
import memoryMaintenanceService from '../../services/memoryMaintenance.js';
import { MEMORY_KINDS, MEMORY_VECTOR_DIMENSIONS } from '../../services/episodicMemory.js';
import { AppError } from '../../core/errors.js';
import { recordHandledError } from '../../core/safe.js';
import { sendError } from '../../middleware/errorHandler.js';

const STATUSES = ['active', 'inactive', 'all'];
const SUBJECT_TYPES = ['engineer', 'team', 'repository', 'general'];
const MAX_CONTENT = 300;

function memoryId(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new AppError('VALIDATION', 'Memory id must be a positive integer.');
  return id;
}

/**
 * @param {{ db?, embedder?, maintenance? }} deps
 */
export function createMemoryRoutes({ db = databaseService, embedder = pythonAIServiceClient, maintenance = memoryMaintenanceService } = {}) {
  const router = express.Router();

  router.get('/memories', async (req, res) => {
    try {
      const status = STATUSES.includes(req.query.status) ? req.query.status : 'active';
      const subjectType = SUBJECT_TYPES.includes(req.query.subjectType) ? req.query.subjectType : null;
      const embeddingModel = maintenance.getEmbeddingModel();
      const [list, stats] = await Promise.all([
        db.listMemories({
          status,
          subjectType,
          search: String(req.query.q || '').slice(0, 100),
          limit: req.query.limit,
          offset: req.query.offset,
        }),
        db.getMemoryStats(embeddingModel),
      ]);
      res.json({
        ...list,
        stats: { ...stats, embeddingModel },
        retention: maintenance.getRetention(),
        requestId: req.requestId,
      });
    } catch (err) {
      return sendError(req, res, err, 'Failed to list memories');
    }
  });

  router.patch('/memories/:id', async (req, res) => {
    try {
      const id = memoryId(req);
      const content = String(req.body?.content ?? '').trim();
      const kind = req.body?.kind ?? null;
      if (!content || content.length > MAX_CONTENT) {
        throw new AppError('VALIDATION', `Memory text must be 1-${MAX_CONTENT} characters.`);
      }
      if (kind !== null && !MEMORY_KINDS.includes(kind)) {
        throw new AppError('VALIDATION', `Kind must be one of: ${MEMORY_KINDS.join(', ')}.`);
      }
      let embedded = null;
      try {
        embedded = await embedder.embedTexts([content]);
        if (embedded.dimensions !== MEMORY_VECTOR_DIMENSIONS) throw new Error(`Embedding model ${embedded.model} has ${embedded.dimensions} dimensions`);
      } catch (err) {
        recordHandledError('routes.admin.memory.edit.embed', err); // saved without a vector; maintenance re-embeds it
        embedded = null;
      }
      const memory = await db.editMemory(id, {
        kind,
        content,
        embedding: embedded?.embeddings?.[0] || null,
        embeddingModel: embedded?.model || null,
      });
      if (!memory) throw new AppError('NOT_FOUND', 'No active memory with this id.');
      res.json({ memory, embedded: Boolean(embedded), requestId: req.requestId });
    } catch (err) {
      return sendError(req, res, err, 'Failed to edit memory');
    }
  });

  router.delete('/memories/:id', async (req, res) => {
    try {
      const deletedIds = await db.deleteMemory(memoryId(req));
      if (deletedIds.length === 0) throw new AppError('NOT_FOUND', 'No memory with this id.');
      res.json({ success: true, deletedIds, requestId: req.requestId });
    } catch (err) {
      return sendError(req, res, err, 'Failed to delete memory');
    }
  });

  router.post('/memories/maintenance', async (req, res) => {
    try {
      const result = await maintenance.runMaintenance();
      if (result.skipped) throw new AppError('CONFLICT', 'Memory maintenance is already running.');
      res.json({ ...result, requestId: req.requestId });
    } catch (err) {
      return sendError(req, res, err, 'Failed to run memory maintenance');
    }
  });

  return router;
}

export default createMemoryRoutes();
