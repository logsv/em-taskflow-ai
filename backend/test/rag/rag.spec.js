import sinon from 'sinon';
import ragService from '../../src/rag/index.js';
import { __test__ } from '../../src/rag/ingest.js';
import { bestExcerpt, keepCitedPassages } from '../../src/rag/retriever.js';
import { setChatModel } from '../../src/llm/index.js';
import pythonAIServiceClient from '../../src/pythonAi/client.js';

describe('RAG Service', () => {
  let fsMock, pdfParseMock;
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    
    // Mock fs
    fsMock = {
      readFile: sinon.stub().resolves(Buffer.from('dummy pdf content')),
      existsSync: sinon.stub().returns(true),
      mkdirSync: sinon.stub(),
    };

    // Mock pdf-parse
    pdfParseMock = sinon.stub().resolves({ text: 'This is a test PDF.' });

    // Inject mocks
    __test__.setFs(fsMock);
    __test__.setInitialized(true);
    __test__.setPdf(pdfParseMock);
    
    // Stub pythonAIServiceClient methods to avoid network timeouts in unit tests
    sandbox.stub(pythonAIServiceClient, 'extractDocument').resolves({ success: false, extraction_method: 'node_fallback' });
    sandbox.stub(pythonAIServiceClient, 'processRAGIngestion').resolves({ success: true, chunks: [{ content: 'This is a test PDF.' }] });
    sandbox.stub(pythonAIServiceClient, 'searchRAG').resolves({ success: true, chunks: [] });
    sandbox.stub(pythonAIServiceClient, 'listDocuments').resolves([]);
  });

  afterEach(() => {
    sandbox.restore();
    // Reset mocks if needed, though beforeEach handles re-creation
  });

  describe('processPDF', () => {
    it('should process a PDF successfully', async () => {
      // Setup
      fsMock.readFile.resolves(Buffer.from('dummy pdf content'));

      // Execute
      const result = await ragService.processPDF('/fake/path/doc.pdf', 'doc.pdf');

      // Verify
      expect(result.success).toBe(true);
      // Depending on chunking implementation, it might be more than 1 chunk
      expect(result.chunks).toBeGreaterThan(0);
      expect(fsMock.readFile.calledWith('/fake/path/doc.pdf')).toBe(true);
      expect(pdfParseMock.called).toBe(true);
      // Stored once, by the Python service, under its own name
      expect(pythonAIServiceClient.processRAGIngestion.args).toEqual([['This is a test PDF.', 'doc.pdf']]);
    });

    it('should handle PDF processing failure', async () => {
      fsMock.readFile.rejects(new Error('File not found'));

      const result = await ragService.processPDF('/fake/path/doc.pdf', 'doc.pdf');

      expect(result.success).toBe(false);
      expect(result.error).toBe('File not found');
    });

    it('reports a failure when the document was not stored', async () => {
      pythonAIServiceClient.processRAGIngestion.rejects(new Error('503 from the document service'));
      const result = await ragService.processPDF('/fake/path/doc.pdf', 'doc.pdf');
      expect(result).toEqual({ success: false, chunks: 0, error: '503 from the document service' });
    });

    it('does not store a Word file as raw bytes when it cannot be read', async () => {
      const result = await ragService.processPDF('/fake/path/plan.docx', 'plan.docx');
      expect(result.success).toBe(false);
      expect(pythonAIServiceClient.processRAGIngestion.called).toBe(false);
    });

    it('should handle PDF with no text', async () => {
      fsMock.readFile.resolves(Buffer.from('dummy pdf content'));
      pdfParseMock.resolves({ text: '' });

      const result = await ragService.processPDF('/fake/path/doc.pdf', 'doc.pdf');

      expect(result.success).toBe(false);
      expect(result.error).toBe('No text content found in PDF');
    });
  });

  describe('answers from documents', () => {
    const passages = [
      { pageContent: 'Refunds need approval from the duty manager.', metadata: { id: 'a', filename: 'refunds.md', chunkIndex: 0 } },
      { pageContent: 'Offices close at six.', metadata: { id: 'b', filename: 'office.md', chunkIndex: 2 } },
    ];
    let reply;
    let asked;
    beforeEach(async () => {
      await ragService.documentChanged('refunds.md');
      asked = [];
      setChatModel({ invoke: async (prompt) => { asked.push(String(prompt)); return { content: reply }; } });
      pythonAIServiceClient.searchRAG.resolves(passages);
      sandbox.stub(pythonAIServiceClient, 'rerankChunks').callsFake(async (_q, docs) => docs);
    });
    afterEach(() => setChatModel(null));

    it('keeps the cited passages as sources, and drops numbers that do not exist', async () => {
      reply = 'The duty manager approves refunds [1]. They are paid daily [7].';
      const result = await ragService.baselineRetrieve('Who approves refunds?');
      expect(result.answer).toBe('The duty manager approves refunds [1]. They are paid daily.');
      expect(asked[0]).toContain('[1] From refunds.md');
      expect(result.sources.map((d) => d.metadata.filename)).toEqual(['refunds.md']);
    });

    it('returns no sources, and caches nothing, when the documents do not have the answer', async () => {
      reply = 'I could not find this in your documents.';
      expect((await ragService.baselineRetrieve('What is the parental leave?')).sources).toEqual([]);
      await ragService.baselineRetrieve('What is the parental leave?');
      expect(asked.length).toBe(2);
    });

    it('never answers a question about one file with a cached answer about another', async () => {
      reply = 'The duty manager [1].';
      await ragService.baselineRetrieve('Five main points');
      for (const filename of ['refunds.md', 'office.md']) {
        const result = await ragService.baselineRetrieve('Five main points', { metadataFilter: { filename } });
        expect(result.fromCache).toBeUndefined();
      }
      expect(asked.length).toBe(3);
    });

    it('answers again after a document changes', async () => {
      reply = 'The duty manager [1].';
      await ragService.baselineRetrieve('Who signs off refunds?');
      await ragService.baselineRetrieve('Who signs off refunds?');
      expect(asked.length).toBe(1);
      await ragService.documentChanged('refunds.md');
      await ragService.baselineRetrieve('Who signs off refunds?');
      expect(asked.length).toBe(2);
    });

    it('does not ask the model when no passage is close to the question', async () => {
      reply = 'Something [1].';
      pythonAIServiceClient.searchRAG.resolves([{ ...passages[0], metadata: { ...passages[0].metadata, similarity: 0.4 } }]);
      const far = await ragService.baselineRetrieve('Write a poem', { minSimilarity: 0.58 });
      expect(far.sources).toEqual([]);
      expect(asked.length).toBe(0);
      pythonAIServiceClient.searchRAG.resolves([{ ...passages[0], metadata: { ...passages[0].metadata, similarity: 0.7 } }]);
      expect((await ragService.baselineRetrieve('Refund approval', { minSimilarity: 0.58 })).sources.length).toBe(1);
    });

    it('renumbers citations to match the sources it keeps', () => {
      expect(keepCitedPassages('B [3]. A and B [1, 3].', ['a', 'x', 'b'])).toEqual({ answer: 'B [1]. A and B [2][1].', sources: ['b', 'a'] });
      expect(keepCitedPassages('No numbers.', ['a', 'b']).sources).toEqual(['a', 'b']);
    });

    it('shows the paragraph that matches the question as evidence', () => {
      const text = '[Document: h.md]\n## On-call\nThe rotation changes on Monday.\nAcknowledge a page within 15 minutes.';
      expect(bestExcerpt(text, 'How fast to acknowledge a page?')).toBe('Acknowledge a page within 15 minutes.');
    });

    it('rejects when the search could not run', async () => {
      pythonAIServiceClient.searchRAG.rejects(new Error('ECONNREFUSED'));
      await expectAsync(ragService.baselineRetrieve('Anything about refunds?')).toBeRejected();
    });
  });

  describe('searchRelevantChunks', () => {
    it('should search for relevant chunks successfully', async () => {
      const query = 'test query';
      const result = await ragService.searchRelevantChunks(query);
      expect(result).toBeDefined();
      expect(Array.isArray(result.chunks)).toBe(true);
    });
  });

  describe('getStatus', () => {
    it('should return status', async () => {
      const status = await ragService.getStatus();
      // Since we mocked vectorStore and chromaClient, it should be ready or partially ready
      // The implementation checks initialized flag which we didn't explicitly set to true via initialize()
      // But we injected vectorStore.
      // Let's just check the structure
      expect(status).toBeDefined();
      expect(status.ready).toBeTrue();
      pythonAIServiceClient.listDocuments.rejects(new Error('ECONNREFUSED'));
      expect(await ragService.getStatus()).toEqual(jasmine.objectContaining({ initialized: true, ready: false }));
    });
  });
});
