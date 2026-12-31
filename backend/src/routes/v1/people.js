import express from 'express';
import { sendError } from '../../middleware/errorHandler.js';
import { readPerson } from '../../application/people/personService.js';
import { prepareBrief } from '../../application/people/briefService.js';

const router = express.Router();

// GET /api/v1/people/:id - A roster member's open work, 1-on-1s and 1-on-1 agenda, read live
router.get('/people/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await readPerson(req.params.id)), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'people.js');
  }
});

// POST /api/v1/people/:id/brief - A short 1-on-1 brief from live records. Uses the model and stores nothing.
router.post('/people/:id/brief', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store').json({ success: true, ...(await prepareBrief(req.params.id)), requestId: req.requestId });
  } catch (error) {
    return sendError(req, res, error, 'people.js');
  }
});

export default router;
