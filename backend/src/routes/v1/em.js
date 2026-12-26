import express from 'express';
import databaseService from '../../db/postgres.js';
import { sendError } from '../../middleware/errorHandler.js';
import { buildDoraResponse, doraResponseFromAudit } from '../../domain/dora.js';
import { readAuditMetrics } from '../../cache/auditMetricsCache.js';

export { buildDoraResponse };
import { currentQuarter } from '../../utils/quarter.js';

const router = express.Router();

/**
 * DORA, sprint and OKR snapshots are no longer stored (ADR-010): agents read Jira, GitHub, Notion
 * and Google Calendar live, and keep the last live result in Redis for at most 5 minutes.
 * /em/dora serves the latest audit's figures with their audit time; the others answer
 * "not measured" instead of serving old database rows.
 */
const NOT_STORED_MESSAGE = 'Not stored: this data is read live from the integrations. Ask in chat for current figures.';

// GET /api/v1/em/dora - DORA and delivery figures of the latest audit
router.get('/em/dora', async (req, res) => {
  try {
    const teamId = req.query.team_id || null;
    res.json({ ...doraResponseFromAudit(await readAuditMetrics(), teamId), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'em.js');
  }
});

// GET /api/v1/em/sbi - Stored Situation-Behavior-Impact coaching records
router.get('/em/sbi', async (req, res) => {
  try {
    const engineerId = req.query.engineer_id || null;
    const records = await databaseService.getSbiRecords(engineerId);
    res.json({
      framework: 'Situation-Behavior-Impact',
      total_records: records.length,
      records,
      ...(records.length ? {} : { message: 'No SBI feedback recorded yet.' }),
      requestId: req.requestId,
    });
  } catch (error) {
    return sendError(req, res, error, 'em.js');
  }
});

// GET /api/v1/em/sprints - Sprint analytics are not stored
router.get('/em/sprints', (req, res) => {
  res.json({
    measured: false,
    active_sprint: null,
    committed_points: null,
    completed_points: null,
    wip_violations: null,
    velocity_completion_pct: null,
    health: null,
    retro_action_items: [],
    data_availability: 'not_stored',
    message: NOT_STORED_MESSAGE,
    requestId: req.requestId,
  });
});

// GET /api/v1/em/okrs - OKRs are not stored (?quarter=Q3, default: current quarter)
router.get('/em/okrs', (req, res) => {
  res.json({
    quarter: req.query.quarter || currentQuarter(),
    measured: false,
    overall_completion_pct: null,
    objectives: [],
    data_availability: 'not_stored',
    message: NOT_STORED_MESSAGE,
    requestId: req.requestId,
  });
});

export default router;
