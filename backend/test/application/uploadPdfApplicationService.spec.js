import { UploadPdfApplicationService } from '../../src/application/upload/UploadPdfApplicationService.js';

describe('UploadPdfApplicationService', () => {
  it('returns a 400 response shape when no file is provided', async () => {
    const service = new UploadPdfApplicationService({ startIngest: jasmine.createSpy('startIngest') });

    const result = await service.processUpload({
      file: null,
      requestId: 'req_missing',
    });

    expect(result.statusCode).toBe(400);
    expect(result.body.error).toBe('No PDF uploaded');
    expect(result.body.requestId).toBe('req_missing');
  });

  it('starts the Temporal ingest workflow and returns 202 with its id', async () => {
    const startIngest = jasmine.createSpy('startIngest').and.resolveTo({ workflowId: 'rag-ingest-1' });
    const service = new UploadPdfApplicationService({ startIngest });

    const result = await service.processUpload({
      file: { path: '/tmp/spec.pdf', originalname: 'spec.pdf' },
      requestId: 'req_upload',
    });

    expect(startIngest).toHaveBeenCalledWith('/tmp/spec.pdf', 'spec.pdf');
    expect(result.statusCode).toBe(202);
    expect(result.body.mode).toBe('temporal');
    expect(result.body.workflowId).toBe('rag-ingest-1');
    expect(result.body.documentId).toBe('spec.pdf');
    expect(result.body.filename).toBe('spec.pdf');
  });

  it('returns 503 and ingests nothing in the request when Temporal is not running', async () => {
    const service = new UploadPdfApplicationService({ startIngest: jasmine.createSpy('startIngest').and.resolveTo(null) });

    const result = await service.processUpload({
      file: { path: '/tmp/spec.pdf', originalname: 'spec.pdf' },
      requestId: 'req_upload',
    });

    expect(result.statusCode).toBe(503);
    expect(result.body.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(result.body.error).toContain('"spec.pdf" was not ingested');
    expect(result.body.requestId).toBe('req_upload');
  });
});
