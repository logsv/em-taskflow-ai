import sinon from 'sinon';
import { log, info, error, warn, debug, logger, redactLogLine, createAxiomStream, maskSecrets } from '../../src/utils/logger.js';

describe('Logger Utils (Pino Structured JSON)', () => {
  let infoSpy;
  let errorSpy;
  let warnSpy;
  let debugSpy;

  beforeEach(() => {
    infoSpy = sinon.spy(logger, 'info');
    errorSpy = sinon.spy(logger, 'error');
    warnSpy = sinon.spy(logger, 'warn');
    debugSpy = sinon.spy(logger, 'debug');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('info & log functions', () => {
    it('should log structured info messages', () => {
      log('Test message');
      
      expect(infoSpy.calledOnce).toBe(true);
      expect(infoSpy.firstCall.args[1]).toBe('Test message');
    });

    it('should handle metadata objects', () => {
      info('User action', { userId: 'u_123' });
      
      expect(infoSpy.calledOnce).toBe(true);
      expect(infoSpy.firstCall.args[0]).toEqual({ userId: 'u_123' });
      expect(infoSpy.firstCall.args[1]).toBe('User action');
    });
  });

  describe('error function', () => {
    it('should log error messages', () => {
      error('Error message', { errCode: 'DB_FAIL' });
      
      expect(errorSpy.calledOnce).toBe(true);
      expect(errorSpy.firstCall.args[0]).toEqual({ errCode: 'DB_FAIL' });
      expect(errorSpy.firstCall.args[1]).toBe('Error message');
    });
  });

  describe('warn function', () => {
    it('should log warning messages', () => {
      warn('Warning message');
      
      expect(warnSpy.calledOnce).toBe(true);
      expect(warnSpy.firstCall.args[1]).toBe('Warning message');
    });
  });

  describe('all logger functions', () => {
    it('should work independently', () => {
      log('Info message');
      error('Error message');
      warn('Warning message');
      
      expect(infoSpy.calledOnce).toBe(true);
      expect(errorSpy.calledOnce).toBe(true);
      expect(warnSpy.calledOnce).toBe(true);
    });
  });

  describe('Axiom shipping', () => {
    const env = { AXIOM_TOKEN: 'test-token', AXIOM_DATASET: 'test-dataset' };
    const fakeTransport = () => ({ on: sinon.stub(), write: sinon.stub() });

    it('removes client IPs and query strings, and keeps the rest', () => {
      const line = JSON.stringify({
        ip: '10.0.0.1',
        url: '/api/oauth/callback?code=secret&state=x',
        statusCode: 200,
        err: { message: 'GET https://example.com/a?q=secret failed' },
        msg: 'Is it done? GET /api/oauth/callback?code=secret 200 (3ms)',
      });

      expect(JSON.parse(redactLogLine(line))).toEqual({
        url: '/api/oauth/callback',
        statusCode: 200,
        err: { message: 'GET https://example.com/a failed' },
        msg: 'Is it done? GET /api/oauth/callback 200 (3ms)',
      });
    });

    it('removes credentials, including those inside Axios errors', () => {
      const line = JSON.stringify({
        err: {
          message: 'Request failed',
          config: { method: 'post', url: 'https://example.com/token?key=s1', headers: { Authorization: 'Bearer s2' }, data: 'client_secret=s3' },
        },
        details: { access_token: 's4', apiKey: 's5', password: 's6', tokenCount: 7 },
      });

      expect(JSON.parse(redactLogLine(line))).toEqual({
        err: { message: 'Request failed', config: { method: 'post', url: 'https://example.com/token' } },
        details: { tokenCount: 7 },
      });
    });

    it('is off without a token or dataset, and under tests', () => {
      const createTransport = sinon.stub().returns(fakeTransport());

      expect(createAxiomStream({ AXIOM_DATASET: 'd' }, createTransport)).toBeNull();
      expect(createAxiomStream({ AXIOM_TOKEN: 't' }, createTransport)).toBeNull();
      expect(createAxiomStream({ ...env, NODE_ENV: 'test' })).toBeNull();
      expect(createTransport.called).toBe(false);
    });

    it('sends redacted lines to the configured dataset and region', () => {
      const transport = fakeTransport();
      const createTransport = sinon.stub().returns(transport);

      createAxiomStream({ ...env, AXIOM_EDGE: 'eu.example' }, createTransport).write('{"ip":"10.0.0.1","msg":"hi"}');

      expect(createTransport.firstCall.args[0].options).toEqual({ token: 'test-token', dataset: 'test-dataset', edge: 'eu.example' });
      expect(transport.write.firstCall.args[0]).toBe('{"msg":"hi"}\n');
    });

    it('stops shipping, without throwing, when the transport fails', () => {
      const stderr = sinon.stub(process.stderr, 'write');
      const transport = fakeTransport();
      transport.write.throws(new Error('the worker has exited'));
      const stream = createAxiomStream(env, () => transport);

      expect(() => { stream.write('{"msg":"a"}'); stream.write('{"msg":"b"}'); }).not.toThrow();
      expect(transport.write.callCount).toBe(1);
      expect(stderr.callCount).toBe(1);
    });
  });

  describe('maskSecrets', () => {
    it('masks credentials by field name and by token format, and keeps the rest', () => {
      expect(maskSecrets({
        headers: { Authorization: 'Bearer abc' },
        note: 'used Bearer abcdefghijklmnop1234 and ghp_abcdefghij0123456789abcd, see Basic responsibilities',
        tokenCount: 7,
      })).toEqual({
        headers: { Authorization: '***' },
        note: 'used Bearer *** and ***, see Basic responsibilities',
        tokenCount: 7,
      });
    });
  });
});
