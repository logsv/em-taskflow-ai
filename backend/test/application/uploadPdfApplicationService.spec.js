import { UploadPdfApplicationService } from '../../src/application/upload/UploadPdfApplicationService.js';

describe('UploadPdfApplicationService', () => {
  it('returns a 400 response shape when no file is provided', async () => {
    const service = new UploadPdfApplicationService({
      rag: {
        processPDF: jasmine.createSpy('processPDF'),
      },
    });

    const result = await service.processUpload({
      file: null,
      requestId: 'req_missing',
    });

    expect(result.statusCode).toBe(400);
    expect(result.body.error).toBe('No PDF uploaded');
    expect(result.body.requestId).toBe('req_missing');
  });

  it('processes a PDF and returns the normalized success payload', async () => {
    const rag = {
      processPDF: jasmine.createSpy('processPDF').and.resolveTo({
        success: true,
        chunks: 7,
      }),
    };
    const service = new UploadPdfApplicationService({ rag });

    const result = await service.processUpload({
      file: {
        path: '/tmp/spec.pdf',
        originalname: 'spec.pdf',
      },
      requestId: 'req_upload',
    });

    expect(rag.processPDF).toHaveBeenCalledWith('/tmp/spec.pdf', 'spec.pdf');
    expect(result.statusCode).toBe(200);
    expect(result.body.status).toBe('success');
    expect(result.body.documentId).toBe('spec.pdf');
    expect(result.body.filename).toBe('spec.pdf');
    expect(result.body.chunks).toBe(7);
  });

  it('drops cached answers when a background upload completes, without anyone polling', async () => {
    let finish;
    const changed = new Promise((resolve) => { finish = resolve; });
    const documentChanged = jasmine.createSpy('documentChanged').and.callFake(async (name) => finish(name));
    let stored;
    const waitForIngest = jasmine.createSpy('waitForIngest').and.returnValue(new Promise((resolve) => { stored = resolve; }));
    const service = new UploadPdfApplicationService({ rag: { documentChanged }, startIngest: async () => ({ workflowId: 'wf1' }), waitForIngest });

    const result = await service.processUpload({ file: { path: '/tmp/spec.pdf', originalname: 'spec.pdf' } });
    expect(result.statusCode).toBe(202);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(waitForIngest).toHaveBeenCalledWith('wf1');
    expect(documentChanged).not.toHaveBeenCalled();
    stored();
    expect(await changed).toBe('spec.pdf');
  });
});
