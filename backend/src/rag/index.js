/**
 * RAG module - Document ingestion and retrieval
 * Centralized access to all RAG functionality
 */

// Re-export ingest functionality
export {
  initializeIngest,
  ingestPDF,
  getIngestStatus,
} from './ingest.js';

// Re-export retrieval functionality
export {
  baselineRetrieve,
  agenticRetrieve,
  simpleRetrieve,
  getRetrieverStatus,
  RELATED_PASSAGE_SIMILARITY,
} from './retriever.js';

// Combined RAG service for backward compatibility
import { initializeIngest, ingestPDF, getIngestStatus } from './ingest.js';
import { baselineRetrieve, agenticRetrieve, simpleRetrieve, getRetrieverStatus } from './retriever.js';
import databaseService from '../db/postgres.js';
import { cacheInvalidator } from '../cache/cacheInvalidator.js';

/**
 * Legacy RAG service interface for backward compatibility
 */
export class RAGService {
  constructor() {
    this.initialized = false;
  }

  async initialize() {
    if (this.initialized) return;
    await initializeIngest();
    this.initialized = true;
  }

  async processPDF(filePath, filename) {
    await this.ensureInitialized();
    return ingestPDF(filePath, filename);
  }

  async listDocuments() {
    await this.ensureInitialized();
    return databaseService.listPdfDocuments();
  }

  async deleteDocument(filename) {
    const deletedChunks = await databaseService.deletePdfDocument(filename);
    await this.documentChanged(filename);
    return deletedChunks;
  }

  /** Drop cached answers: they may quote the old document, or be missing the new one. */
  async documentChanged(filename) {
    await cacheInvalidator.invalidateDocument(filename);
    await cacheInvalidator.invalidateDomain('rag');
  }

  async getDocument(documentId) {
    const docs = await this.listDocuments();
    return docs.find((doc) => doc.id === documentId) || null;
  }

  async queryDocument(documentId, query, options = {}) {
    await this.ensureInitialized();
    const ragMode = options.mode === 'advanced' ? 'advanced' : 'baseline';
    const topK = options.topK || 6;
    const metadataFilter = { filename: documentId };

    if (ragMode === 'advanced') {
      return agenticRetrieve(query, { topK, metadataFilter });
    }
    return baselineRetrieve(query, { topK, metadataFilter });
  }

  async searchRelevantChunks(query, topK = 5) {
    const pythonAIServiceClient = (await import('../pythonAi/client.js')).default;
    const res = await pythonAIServiceClient.searchRAG(query, topK);
    const chunks = Array.isArray(res) ? res : (res?.chunks || []);
    chunks.chunks = chunks;
    return chunks;
  }

  async baselineRetrieve(query, options = {}) {
    await this.ensureInitialized();
    return baselineRetrieve(query, options);
  }

  async agenticRetrieve(query, options = {}) {
    await this.ensureInitialized();
    return agenticRetrieve(query, options);
  }

  async getStatus() {
    const ingestStatus = await getIngestStatus();
    const retrieverStatus = await getRetrieverStatus();
    
    return {
      ready: ingestStatus.initialized && ingestStatus.vectorStore,
      ...ingestStatus,
      ...retrieverStatus,
    };
  }

  async ensureInitialized() {
    if (!this.initialized) {
      await this.initialize();
    }
  }
}

// Export singleton instance for backward compatibility
const ragService = new RAGService();
export default ragService;
