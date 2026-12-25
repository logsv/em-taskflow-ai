import ragService from '../../rag/index.js';
import { startRAGIngestWorkflow, waitForWorkflowResult } from '../../temporal/client.js';
import { warn } from '../../utils/logger.js';
import { background, swallow } from '../../core/safe.js';

export class UploadPdfApplicationService {
  constructor({ rag = ragService, startIngest = startRAGIngestWorkflow, waitForIngest = waitForWorkflowResult } = {}) {
    this.ragService = rag;
    this.startIngest = startIngest;
    this.waitForIngest = waitForIngest;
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

    // Try Temporal Durable Workflow first
    try {
      const temporalRes = await this.startIngest(file.path, filename);
      if (temporalRes && temporalRes.workflowId) {
        // Cached answers are dropped when the document is stored, whether or not anyone polls.
        background('upload.documentChanged', async () => {
          await this.waitForIngest(temporalRes.workflowId);
          await this.ragService.documentChanged(filename);
        });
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
      warn({ module: 'upload', action: 'startRAGIngestWorkflowFallback', filename, err }, 'Temporal workflow trigger fallback');
    }

    // Direct synchronous fallback
    const result = await this.ragService.processPDF(file.path, filename);
    if (!result.success) {
      return {
        statusCode: 500,
        body: {
          error: 'The document was not added',
          details: result.error,
          requestId,
        },
      };
    }

    await this.ragService.documentChanged?.(filename)?.catch(swallow('application.upload.UploadPdfApplicationService.processUpload'));

    return {
      statusCode: 200,
      body: {
        status: 'success',
        mode: 'direct',
        documentId: filename,
        filename,
        chunks: result.chunks,
        requestId,
      },
    };
  }
}

const uploadPdfApplicationService = new UploadPdfApplicationService();
export default uploadPdfApplicationService;
