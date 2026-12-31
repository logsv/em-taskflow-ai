import express from 'express';
import { sendError } from '../../middleware/errorHandler.js';
import { checkJiraSpace } from '../../application/spaceHealth/spaceHealthService.js';

const router = express.Router();

// POST /api/v1/space-health/jira - Counts what needs care in the open tickets. Uses the model; stores and changes nothing.
router.post('/space-health/jira', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await checkJiraSpace()), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'spaceHealth.js');
  }
});

export default router;
