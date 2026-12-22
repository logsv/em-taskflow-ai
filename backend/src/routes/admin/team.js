/**
 * Admin: team roster and roster sync.
 */
import express from 'express';
import databaseService from '../../db/postgres.js';
import identityService from '../../services/identityService.js';
import { sendError } from '../../middleware/errorHandler.js';
import { AppError } from '../../core/errors.js';
import { executeTeamDiscoveryWorkflow, getWorkflowStatus } from '../../temporal/client.js';
import { describeSchedule } from '../../temporal/schedules.js';

const TEAM_SYNC_SCHEDULE_ID = 'team-sync-schedule';
const TEAM_SYNC_INTERVAL_MINUTES = 6 * 60;
const temporalUnavailable = (what) => new AppError('DEPENDENCY_UNAVAILABLE', `Temporal is not running, so ${what}. Start it with \`docker compose up -d temporal\`.`);
const RUN_STATUS = { RUNNING: 'RUNNING', COMPLETED: 'SUCCESS', FAILED: 'ERROR', TIMED_OUT: 'ERROR', TERMINATED: 'ERROR', CANCELLED: 'ERROR' };

const router = express.Router();

router.get('/team', async (req, res) => {
  try {
    let members = await identityService.getAllMembers();
    if (members.length === 0) {
      // Auto-populate baseline on initial empty load
      const syncRes = await identityService.autoDiscoverAndSync();
      members = syncRes.members;
    }
    res.json({
      success: true,
      count: members.length,
      members,
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to retrieve team members');
  }
});

// GET /api/admin/team/owner - The signed-in owner's roster profile, or null when it is not known
router.get('/team/owner', async (req, res) => {
  try {
    const owner = await identityService.getOwnerMember();
    res.json({ success: true, owner: owner ? { id: owner.id, displayName: owner.displayName } : null, requestId: req.requestId });
  } catch (err) {
    return sendError(req, res, err, 'Failed to read the owner profile');
  }
});

// GET /api/admin/team/sync/status - Team sync runs on the Temporal `team-sync-schedule` (ADR-014)
router.get('/team/sync/status', async (req, res) => {
  try {
    const schedule = await describeSchedule(TEAM_SYNC_SCHEDULE_ID);
    if (!schedule) throw temporalUnavailable('the team sync status cannot be read');
    const last = schedule.lastWorkflowId ? await getWorkflowStatus(schedule.lastWorkflowId) : null;
    res.json({
      success: true,
      worker: {
        worker: `Temporal schedule ${TEAM_SYNC_SCHEDULE_ID}`,
        isRunning: last?.status === 'RUNNING',
        lastRunAt: schedule.lastRunAt,
        lastRunStatus: last ? (RUN_STATUS[last.status] || last.status) : 'IDLE',
        intervalMinutes: TEAM_SYNC_INTERVAL_MINUTES,
        nextRunAt: schedule.nextRunAt,
        paused: schedule.paused,
      },
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to read team sync status');
  }
});

// POST /api/admin/team/sync - 1-Click Parallel Auto-Discovery via the Temporal team workflow (no in-process fallback)
router.post('/team/sync', async (req, res) => {
  const startTime = Date.now();
  try {
    const temporalRes = await executeTeamDiscoveryWorkflow();
    if (!temporalRes || temporalRes.status !== 'COMPLETED' || !temporalRes.result) {
      throw temporalUnavailable('the team sync did not run');
    }
    const workflowResult = temporalRes.result;
    const durationMs = Date.now() - startTime;
    return res.json({
      success: true,
      workflowId: temporalRes.workflowId,
      runId: temporalRes.runId,
      executionMode: 'temporal',
      message: `Successfully auto-discovered and synchronized ${workflowResult.syncedCount} team member(s) across GitHub, Jira, Notion, and Google Calendar (4 Parallel Node.js Temporal Activities)`,
      syncedCount: workflowResult.syncedCount,
      syncedAt: new Date().toISOString(),
      durationMs,
      worker: {
        worker: 'Node.js Temporal Worker (team-sync-queue)',
        isRunning: false,
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'SUCCESS',
        workflowId: temporalRes.workflowId,
      },
      members: workflowResult.members,
      toolBreakdown: workflowResult.toolBreakdown,
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to auto-discover team members');
  }
});

// POST /api/admin/team - Add team member manually
router.post('/team', async (req, res) => {
  try {
    const saved = await databaseService.upsertTeamMember(req.body || {});
    await identityService.getAllMembers();
    res.json({
      success: true,
      message: `Team member ${saved.displayName} saved successfully`,
      member: saved,
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to add team member');
  }
});

const CLEARABLE = { currentLevel: 'current_level', targetLevel: 'target_level', tenureMonths: 'tenure_months' };
/** Fields the owner sent empty on purpose; fields left out of the request keep their value. */
const emptiedFields = (body = {}) => Object.keys(CLEARABLE).filter((f) => f in body && (body[f] === null || body[f] === '')).map((f) => CLEARABLE[f]);

// PUT /api/admin/team/:id - Update team member
router.put('/team/:id', async (req, res) => {
  try {
    const saved = await databaseService.upsertTeamMember({
      ...req.body,
      id: req.params.id,
    }, { clear: emptiedFields(req.body) });
    await identityService.getAllMembers();
    res.json({
      success: true,
      message: `Team member ${saved.displayName} updated successfully`,
      member: saved,
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to update team member');
  }
});

// DELETE /api/admin/team/:id - Remove team member
router.delete('/team/:id', async (req, res) => {
  try {
    await databaseService.deleteTeamMember(req.params.id);
    await identityService.getAllMembers();
    res.json({
      success: true,
      message: 'Team member deleted successfully',
      requestId: req.requestId,
    });
  } catch (err) {
    return sendError(req, res, err, 'Failed to delete team member');
  }
});

// POST /api/admin/temporal/slack-post/request - Initiate draft Slack post in Temporal HITL queue

export default router;
