/**
 * RAG document chunks (delegates to the Python AI service).
 * Methods are mixed into DatabaseService (src/db/postgres.js); `this` is the service.
 */
import pythonAIServiceClient from '../../pythonAi/client.js';

export class DocumentRepository {
  async hybridSearchPdfChunks({ query, embedding = null, topK = 20, metadataFilter = null } = {}) {
    const filterFilename = metadataFilter?.filename || '';
    const results = await pythonAIServiceClient.searchRAG(query, topK, filterFilename);
    return results.map((r) => ({
      id: r.metadata.id,
      documentId: r.metadata.filename,
      filename: r.metadata.filename,
      chunkIndex: r.metadata.chunkIndex,
      content: r.pageContent,
      parentContent: r.metadata.parentContent,
      score: r.metadata.score,
      similarity: r.metadata.similarity,
    }));
  }

  async getPdfChunksByFilename(filename, topK = 100) {
    const results = await pythonAIServiceClient.getDocumentChunks(filename);
    return results.slice(0, topK).map((r) => ({
      id: r.metadata.id,
      documentId: r.metadata.filename,
      filename: r.metadata.filename,
      chunkIndex: r.metadata.chunkIndex,
      content: r.pageContent,
      parentContent: r.metadata.parentContent,
      score: r.metadata.score,
    }));
  }

  async deletePdfDocument(filename) {
    const res = await pythonAIServiceClient.deleteDocument(filename);
    return res?.deleted_chunks || 0;
  }

  async listPdfDocuments() {
    const docs = await pythonAIServiceClient.listDocuments();
    return docs.map((d) => ({
      id: d.filename,
      filename: d.filename,
      chunkCount: d.total_chunks,
      lastUpdated: d.created_at,
    }));
  }
}
