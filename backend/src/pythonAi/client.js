/**
 * Python AI microservice client (HTTP REST)
 * Provides type-safe calls for Document Extraction, 512-Token Chunking, PostgreSQL RAG Search, and Document CRUD.
 */

import axios from 'axios';
import config from '../config.js';
import { z } from 'zod';
import { warn, debug, error as logError, requestContext } from '../utils/logger.js';
import { incCounter } from '../core/metrics.js';

/** Response shapes of the Python AI service (see services/python-ai-service/app/api/rest_router.py). */
const SearchResponseSchema = z.object({
  results: z.array(z.object({
    id: z.union([z.string(), z.number()]),
    content: z.string(),
    filename: z.string(),
    chunk_index: z.number().int().nullable().optional(),
    parent_content: z.string().nullable().optional(),
    similarity: z.number().nullable().optional(),
    score: z.number().nullable().optional(),
  }).passthrough()),
}).passthrough();

const RerankResponseSchema = z.object({
  reranked_chunks: z.array(z.object({ id: z.union([z.string(), z.number()]), rerank_score: z.number() }).passthrough()),
}).passthrough();

const DocumentsResponseSchema = z.object({
  documents: z.array(z.object({ filename: z.string() }).passthrough()),
}).passthrough();

const toChunk = (r) => ({
  pageContent: r.content,
  metadata: {
    id: r.id,
    filename: r.filename,
    chunkIndex: r.chunk_index,
    parentContent: r.parent_content,
    score: typeof r.score === 'number' ? r.score : null,
    similarity: typeof r.similarity === 'number' ? r.similarity : null,
  },
});

/** Parse a Python response; on a contract mismatch, log + count it and return null. */
function validateResponse(endpoint, schema, data) {
  const parsed = schema.safeParse(data);
  if (parsed.success) return parsed.data;
  incCounter('python_contract_violation_total', { endpoint }, 1, 'Python AI service responses that did not match the expected schema');
  logError({ module: 'pythonAIServiceClient', action: 'contractViolation', endpoint, issues: parsed.error.issues.slice(0, 3) }, `Python AI service response for ${endpoint} did not match the expected schema`);
  return null;
}

/** File types that are safe to read as UTF-8 text when the Python extractor is unavailable. */
const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|tsv|json|ya?ml|log)$/i;

const PYTHON_AI_REST_URL = process.env.PYTHON_AI_SERVICE_URL || 'http://localhost:8000';

/** Calls to the Python service (and only those) carry the request and trace ID, so its logs and spans join up. */
export function attachRequestHeaders(request) {
  const { requestId, trace } = requestContext.getStore() || {};
  if (request.url?.startsWith(`${PYTHON_AI_REST_URL}/`)) {
    if (requestId) request.headers['x-request-id'] = requestId;
    if (trace?.id) request.headers['x-trace-id'] = trace.id;
  }
  return request;
}
axios.interceptors.request.use(attachRequestHeaders);

class PythonAIServiceClient {
  constructor() {
    this.baseUrl = PYTHON_AI_REST_URL;
  }

  /**
   * Fast-path document and image text extraction (<1.5s)
   */
  async extractDocument(fileBuffer, filename, mimeType = '') {
    try {
      const FormDataModule = (await import('form-data')).default;
      const formData = new FormDataModule();
      formData.append('file', fileBuffer, { filename, contentType: mimeType || 'application/octet-stream' });

      const response = await axios.post(`${this.baseUrl}/api/v1/extract`, formData, {
        headers: formData.getHeaders(),
        timeout: 10000,
      });

      if (response.data && response.data.success) {
        return response.data;
      }
      return {
        success: false,
        filename,
        extracted_text: '',
        page_count: 0,
        extraction_method: 'error',
        error_message: response.data?.error_message || 'Extraction failed',
      };
    } catch (error) {
      warn({ module: 'pythonAIServiceClient', action: 'extractDocumentFallback', filename, err: error }, `Python AI Service extraction fallback for ${filename}`);
      incCounter('python_service_fallback_total', { endpoint: 'extract' }, 1, 'Python AI service calls that fell back');
      // Only plain-text formats can be read without the extractor. Decoding a PDF/DOCX/image as
      // UTF-8 produced garbage that was passed to the model as "extracted text".
      if (!TEXT_EXTENSIONS.test(filename) && !/^text\//.test(mimeType || '')) {
        return {
          success: false,
          filename,
          extracted_text: '',
          page_count: 0,
          extraction_method: 'unavailable',
          error_message: 'The document extraction service is unavailable, so this file type cannot be read right now.',
        };
      }
      try {
        const text = fileBuffer.toString('utf-8');
        return {
          success: true,
          filename,
          extracted_text: text,
          page_count: 1,
          extraction_method: 'node_fallback',
          error_message: '',
        };
      } catch (err) {
        return {
          success: false,
          filename,
          extracted_text: '',
          page_count: 0,
          extraction_method: 'failed',
          error_message: err.message,
        };
      }
    }
  }

  /** Record a failed document call, then rethrow: an outage must not look like "no documents". */
  documentCallFailed(action, error) {
    warn({ module: 'pythonAIServiceClient', action, err: error }, `Python AI service call failed: ${action}`);
    incCounter('python_service_failure_total', { endpoint: action }, 1, 'Python AI service document calls that failed');
    throw error;
  }

  /**
   * Split a document into chunks, embed them and store them. Throws if they were not stored.
   */
  async processRAGIngestion(text, filename) {
    try {
      // Every chunk is embedded by the local model, so a long document takes a while.
      const response = await axios.post(`${this.baseUrl}/api/v1/rag/chunk`, { filename, text }, { timeout: 120000 });
      if (!Array.isArray(response.data?.chunks)) throw new Error('The document service returned an unexpected answer.');
      return { success: true, filename, chunks: response.data.chunks, total_chunks: response.data.total_chunks };
    } catch (error) {
      return this.documentCallFailed('processRAGIngestion', error);
    }
  }

  /**
   * Hybrid search (full text + vectors) and reranking. Throws when the search could not run.
   */
  async searchRAG(query, topK = 5, filterFilename = '') {
    try {
      const response = await axios.post(`${this.baseUrl}/api/v1/rag/search`, {
        query,
        top_k: topK,
        filter_filename: filterFilename,
      }, { timeout: 30000 });
      return (validateResponse('rag/search', SearchResponseSchema, response.data)?.results || []).map(toChunk);
    } catch (error) {
      return this.documentCallFailed('searchRAG', error);
    }
  }

  /**
   * List the stored documents
   */
  async listDocuments() {
    try {
      const response = await axios.get(`${this.baseUrl}/api/v1/rag/documents`, { timeout: 5000 });
      return validateResponse('rag/documents', DocumentsResponseSchema, response.data)?.documents || [];
    } catch (error) {
      return this.documentCallFailed('listDocuments', error);
    }
  }

  /**
   * All stored chunks of one document
   */
  async getDocumentChunks(filename) {
    try {
      const response = await axios.get(
        `${this.baseUrl}/api/v1/rag/documents/${encodeURIComponent(filename)}/chunks`,
        { timeout: 8000 }
      );
      return (response.data?.chunks || []).map(toChunk);
    } catch (error) {
      return this.documentCallFailed('getDocumentChunks', error);
    }
  }

  /**
   * Delete a document and its chunks
   */
  async deleteDocument(filename) {
    try {
      const response = await axios.delete(`${this.baseUrl}/api/v1/rag/documents/${encodeURIComponent(filename)}`, { timeout: 5000 });
      return response.data;
    } catch (error) {
      return this.documentCallFailed('deleteDocument', error);
    }
  }

  /**
   * Cross-Encoder Reranking to eliminate hallucinations
   */
  async rerankChunks(query, candidateChunks, topN = 5) {
    if (!Array.isArray(candidateChunks) || candidateChunks.length === 0) {
      return candidateChunks || [];
    }

    try {
      const payload = {
        query,
        candidate_chunks: candidateChunks.map((c, i) => ({
          id: c.id || `chunk_${i}`,
          content: c.pageContent || c.content || '',
          filename: c.metadata?.filename || c.filename || '',
          chunk_index: c.metadata?.chunkIndex ?? c.chunkIndex ?? 0,
        })),
        top_n: topN,
      };

      const response = await axios.post(`${this.baseUrl}/api/v1/rag/rerank`, payload, { timeout: 30000 });
      
      const data = validateResponse('rag/rerank', RerankResponseSchema, response.data);
      if (data && data.reranked_chunks.length > 0) {
        const rerankedMap = new Map(data.reranked_chunks.map((r) => [r.id, r.rerank_score]));
        
        const rerankedDocs = candidateChunks
          .map((doc, i) => {
            const docId = doc.id || `chunk_${i}`;
            const score = rerankedMap.get(docId);
            if (score !== undefined) {
              return { doc, score };
            }
            return null;
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score)
          .map((item) => {
            item.doc.metadata = { ...item.doc.metadata, rerankScore: item.score };
            return item.doc;
          });

        if (rerankedDocs.length > 0) {
          return rerankedDocs.slice(0, topN);
        }
      }
    } catch (error) {
      warn({ module: 'pythonAIServiceClient', action: 'rerankChunksFallback', err: error }, 'Cross-Encoder reranking fallback');
      incCounter('python_service_fallback_total', { endpoint: 'rerankChunks' }, 1, 'Python AI service calls that fell back');
    }

    return candidateChunks.slice(0, topN);
  }
}

const pythonAIServiceClient = new PythonAIServiceClient();
export default pythonAIServiceClient;
