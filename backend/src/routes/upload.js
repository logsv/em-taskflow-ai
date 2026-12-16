import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { attachSessionContext } from '../middleware/sessionContext.js';
import { startChatFileExtractWorkflow, getWorkflowStatus, temporalUnavailableError } from '../temporal/client.js';
import { warn, error, debug } from '../utils/logger.js';
import { sendError } from '../middleware/errorHandler.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();
const tempDir = path.join(__dirname, '../../data/pdfs/');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, tempDir),
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${uniqueSuffix}_${file.originalname}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB max limit
});

/**
 * POST /api/chat/upload
 * Starts the Temporal ChatFileExtractWorkflow (no in-request fallback, ADR-014); 503 when Temporal is down
 */
router.post('/', upload.single('file'), attachSessionContext, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { originalname, mimetype, path: filePath, size } = req.file;
    debug({ module: 'upload', action: 'receiveChatUpload', originalname, mimetype, size }, `Chat file upload received: ${originalname}`);

    try {
      const temporalRes = await startChatFileExtractWorkflow(filePath, originalname, mimetype);
      if (temporalRes && temporalRes.workflowId) {
        return res.status(202).json({
          status: 'processing',
          mode: 'temporal',
          workflowId: temporalRes.workflowId,
          filename: originalname,
          requestId: req.requestId,
        });
      }
    } catch (err) {
      warn({ module: 'upload', action: 'startChatFileExtractWorkflow', filename: originalname, err }, 'Could not start the chat file extract workflow');
    }

    throw temporalUnavailableError(`"${originalname}" was not extracted`);
  } catch (err) {
    error({ module: 'upload', action: 'chatUploadError', err }, 'Chat upload failed');
    return sendError(req, res, err, 'File attachment extraction failed');
  }
});

/**
 * GET /api/chat/upload/workflows/:workflowId
 * Poll workflow completion status for Chat File Extraction
 */
router.get('/workflows/:workflowId', async (req, res) => {
  try {
    const { workflowId } = req.params;
    const wfStatus = await getWorkflowStatus(workflowId);
    if (!wfStatus) {
      return res.status(404).json({
        error: 'Workflow status unavailable',
        requestId: req.requestId,
      });
    }

    if (wfStatus.status === 'COMPLETED' && wfStatus.result) {
      const result = wfStatus.result;
      const attachmentPayload = {
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        filename: result.filename || 'file',
        mimeType: 'application/octet-stream',
        extractedText: result.extracted_text || '',
        pageCount: result.page_count || 1,
        extractionMethod: result.extraction_method || 'temporal_activity',
        timestamp: new Date().toISOString(),
      };

      return res.json({
        status: 'COMPLETED',
        mode: 'temporal',
        workflowId,
        attachment: attachmentPayload,
        requestId: req.requestId,
      });
    }

    return res.json({
      status: wfStatus.status,
      mode: 'temporal',
      workflowId,
      error: wfStatus.error || undefined,
      requestId: req.requestId,
    });
  } catch (error) {
    return sendError(req, res, error, 'Failed to query chat workflow status');
  }
});

export default router;
