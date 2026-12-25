import { attachRequestContext, createRateLimiter, keepRequestContext } from '../../src/middleware/hardening.js';
import config from '../../src/config.js';
import { requestContext } from '../../src/utils/logger.js';

describe('Request limit', () => {
  const TOKEN = 'rate-limit-test-token-000000000000';
  let saved;

  beforeEach(() => {
    saved = config.auth;
    config.auth = { ...saved, token: TOKEN };
  });
  afterEach(() => { config.auth = saved; });

  /** How many of `count` requests get through. */
  const allowed = (count, headers) => {
    const limiter = createRateLimiter();
    let passed = 0;
    const res = { setHeader() {}, status() { return this; }, json() { return this; } };
    for (let i = 0; i < count; i += 1) limiter({ headers, ip: '10.9.8.7' }, res, () => { passed += 1; });
    return passed;
  };

  it('does not lock out the signed-in owner when others on the same address use up theirs', () => {
    expect(allowed(200, {})).toBe(120);
    expect(allowed(200, { authorization: 'Bearer wrong' })).toBe(0);
    expect(allowed(700, { authorization: `Bearer ${TOKEN}` })).toBe(600);
  });
});

describe('Request context', () => {
  it('makes the request ID available to everything the request runs', () => {
    const req = {};
    let seen;
    attachRequestContext(req, { setHeader() {} }, () => { seen = requestContext.getStore().requestId; });
    expect(seen).toBe(req.requestId);
    expect(requestContext.getStore()).toBeUndefined();
  });

  it('is kept after a middleware that continues outside the request, as multer does', () => {
    const req = {};
    let resume;
    let seen;
    attachRequestContext(req, { setHeader() {} }, () => {
      keepRequestContext((_req, _res, next) => { resume = next; })(req, {}, () => { seen = requestContext.getStore()?.requestId; });
    });
    resume();
    expect(seen).toBe(req.requestId);
  });
});
