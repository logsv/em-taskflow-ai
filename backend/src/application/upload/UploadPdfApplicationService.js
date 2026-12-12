import { startRAGIngestWorkflow, temporalUnavailableError } from '../../temporal/client.js';
import { toClientError } from '../../core/errors.js';
import { cacheInvalidator } from '../../cache/cacheInvalidator.js';
import { warn } from '../../utils/logger.js';
import { swallow } from '../../core/safe.js';

/** PDF ingestion runs only as the Temporal RAG ingest workflow (ADR-014): no in-request fallback. */
export class UploadPdfApplicationService {
  /** @param {{ startIngest?: Function }} [deps] test seam for the workflow start */
  constructor({ startIngest = startRAGIngestWorkflow } = {}) {
    this.startIngest = startIngest;
  }

  async processUpload({ file, requestId = null }) {
    if (!file) {
      return {
        statusCode: 400,
        body: {
          error: 'No PDF uploaded',
          requestId,
        },
      };
    }

    const filename = file.originalname || 'unknown.pdf';

    // Trigger event-driven cache invalidation for this document
    cacheInvalidator.invalidateDocument(filename).catch(swallow('application.upload.UploadPdfApplicationService.processUpload'));

    try {
      const temporalRes = await this.startIngest(file.path, filename);
      if (temporalRes && temporalRes.workflowId) {
        return {
          statusCode: 202,
          body: {
            status: 'processing',
            mode: 'temporal',
            workflowId: temporalRes.workflowId,
            documentId: filename,
            filename,
            requestId,
          },
        };
      }
    } catch (err) {
      warn({ module: 'upload', action: 'startRAGIngestWorkflow', filename, err }, 'Could not start the RAG ingest workflow');
    }

    const { status, body } = toClientError(temporalUnavailableError(`"${filename}" was not ingested`), requestId);
    return { statusCode: status, body };
  }
}

const uploadPdfApplicationService = new UploadPdfApplicationService();
export default uploadPdfApplicationService;
