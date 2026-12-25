import crypto from 'crypto';
import { AsyncResource } from 'node:async_hooks';
import { authenticateRequest } from './auth.js';
import { runWithRequestContext } from '../utils/logger.js';

const REQUEST_WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 120;
// The signed-in owner: several open pages that refresh themselves must not lock the app.
const MAX_OWNER_REQUESTS_PER_WINDOW = 600;
const requestBuckets = new Map();

function clientKey(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function attachRequestContext(req, res, next) {
  const requestId = crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);
  // Log lines and calls to the Python service made while handling this request carry its ID.
  runWithRequestContext({ requestId }, () => next());
}

/**
 * Wraps a middleware that continues from stream events (multer), where the request context would
 * otherwise be lost for the handlers after it.
 */
export const keepRequestContext = (middleware) => (req, res, next) => middleware(req, res, AsyncResource.bind(next));

export function createRateLimiter() {
  return (req, res, next) => {
    const now = Date.now();
    const isOwner = Boolean(authenticateRequest(req));
    // The owner has a bucket of their own, so unauthenticated requests cannot use it up.
    const key = isOwner ? 'owner' : `client:${clientKey(req)}`;
    const limit = isOwner ? MAX_OWNER_REQUESTS_PER_WINDOW : MAX_REQUESTS_PER_WINDOW;
    const existing = requestBuckets.get(key);

    if (!existing || now > existing.resetAt) {
      requestBuckets.set(key, {
        count: 1,
        resetAt: now + REQUEST_WINDOW_MS,
      });
      return next();
    }

    if (existing.count >= limit) {
      const retryAfterSeconds = Math.ceil((existing.resetAt - now) / 1000);
      res.setHeader('retry-after', String(Math.max(1, retryAfterSeconds)));
      return res.status(429).json({
        error: 'Too many requests',
        requestId: req.requestId,
      });
    }

    existing.count += 1;
    return next();
  };
}
