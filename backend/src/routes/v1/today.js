import express from 'express';
import { sendError } from '../../middleware/errorHandler.js';
import { readToday } from '../../application/today/todayService.js';

const router = express.Router();

// GET /api/v1/today/:source - One live part of "My Day" (meetings needs ?start=&end= ISO times)
router.get('/today/:source', async (req, res) => {
  try {
    const result = await readToday(req.params.source, req.query);
    res.set('Cache-Control', 'no-store').json({ success: true, ...result, requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'today.js');
  }
});

export default router;
