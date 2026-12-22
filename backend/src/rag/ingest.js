/**
 * RAG ingestion: read the file, then hand its text to the Python AI service, which splits,
 * embeds and stores it. This is the direct path, used when Temporal is not available.
 */

import fs from 'fs/promises';
import pdf from 'pdf-parse/lib/pdf-parse.js';
import { getRagConfig } from '../config.js';
import databaseService from '../db/postgres.js';
import pythonAIServiceClient from '../pythonAi/client.js';
import { info, warn, error } from '../utils/logger.js';
import { recordHandledError } from '../core/safe.js';

// Dependencies for injection
let fsModule = fs;
let pdfModule = pdf;

let initialized = false;

/**
 * Turn ingestion and search on, unless RAG is disabled in the configuration.
 */
export async function initializeIngest() {
  if (initialized) return;
  if (!getRagConfig().enabled) {
    warn({ module: 'ragIngest', action: 'initializeIngest' }, 'RAG is disabled in configuration');
    return;
  }
  initialized = true;
}

/** The document's text: from the Python extractor, or for PDFs the local parser when that is down. */
async function readText(dataBuffer, filename) {
  const extracted = await pythonAIServiceClient.extractDocument(dataBuffer, filename, '');
  if (extracted?.success && extracted.extracted_text) return extracted.extracted_text;
  if (!filename.toLowerCase().endsWith('.pdf')) {
    throw new Error(extracted?.error_message || 'No text content found in document');
  }
  const parsed = await pdfModule(dataBuffer).catch((err) => {
    recordHandledError('rag.ingest.readText', err);
    return null;
  });
  return parsed?.text || '';
}

/**
 * Read a document and store it for search. Reports failure instead of throwing.
 */
export async function ingestPDF(filePath, filename) {
  const startTime = Date.now();
  try {
    const text = await readText(await fsModule.readFile(filePath), filename);
    if (!text.trim()) {
      throw new Error(filename.toLowerCase().endsWith('.pdf') ? 'No text content found in PDF' : 'No text content found in document');
    }

    // Throws if the document was not stored.
    const stored = await pythonAIServiceClient.processRAGIngestion(text, filename);
    if (!stored?.success || stored.chunks.length === 0) throw new Error('The document could not be stored.');

    info('Document ingestion completed', { filename, chunksCount: stored.chunks.length, durationMs: Date.now() - startTime });
    return { success: true, chunks: stored.chunks.length };
  } catch (err) {
    error('Document ingestion failed', { filename, err: err.message });
    return { success: false, chunks: 0, error: err.message };
  }
}

/**
 * Get ingestion status
 */
export async function getIngestStatus() {
  let docCount = 0;
  let reachable = false;
  try {
    const docs = await databaseService.listPdfDocuments();
    docCount = docs.reduce((acc, d) => acc + (d.chunkCount || 0), 0);
    reachable = true;
  } catch (e) { recordHandledError('rag.ingest.getIngestStatus', e); }

  return {
    initialized,
    vectorStore: reachable,
    collectionInfo: { name: 'pdf_chunks', count: docCount },
  };
}

// Test hooks
export const __test__ = {
  setFs: (mock) => { fsModule = mock; },
  setPdf: (mock) => { pdfModule = mock; },
  setInitialized: (val) => { initialized = val; },
};
