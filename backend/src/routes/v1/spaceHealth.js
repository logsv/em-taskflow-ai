import express from 'express';
import { sendError } from '../../middleware/errorHandler.js';
import { checkJiraSpace, checkNotionSection, findNotionPages } from '../../application/spaceHealth/spaceHealthService.js';

const router = express.Router();

// POST /api/v1/space-health/jira - Counts what needs care in the open tickets. Uses the model; stores and changes nothing.
router.post('/space-health/jira', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await checkJiraSpace()), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'spaceHealth.js');
  }
});

// GET /api/v1/space-health/notion/pages?query= - Pages to choose a section from
router.get('/space-health/notion/pages', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await findNotionPages(req.query.query)), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'spaceHealth.js');
  }
});

// POST /api/v1/space-health/notion { pageId } - The same check for a page and everything under it
router.post('/space-health/notion', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await checkNotionSection(req.body?.pageId)), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'spaceHealth.js');
  }
});

export default router;
