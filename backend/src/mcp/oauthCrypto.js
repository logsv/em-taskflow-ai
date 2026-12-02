/**
 * Encryption at rest for OAuth tokens (integration_credentials, oauth_pending_states).
 *
 * Format: `v1:<iv>:<authTag>:<ciphertext>` (base64url), AES-256-GCM with a key derived from
 * CREDENTIALS_ENC_KEY (SHA-256). Without a key, values are stored as `plain:<value>`: only allowed
 * outside production (src/index.js and src/worker.js refuse to start in production without it).
 * Reading accepts both forms, so setting a key later re-encrypts each token on its next save.
 *
 * Never log the values passed in or returned here.
 */
import crypto from 'crypto';
import { getCredentialsConfig } from '../config.js';
import { AppError } from '../core/errors.js';
import { warn } from '../utils/logger.js';

const VERSION = 'v1';
const PLAIN_PREFIX = 'plain:';
let warnedPlain = false;

function secret() {
  return getCredentialsConfig()?.encryptionKey || '';
}

export function isOAuthEncryptionConfigured() {
  return secret().length > 0;
}

function key() {
  return crypto.createHash('sha256').update(secret()).digest();
}

/** @param {string|null|undefined} value @returns {string|null} */
export function encryptSecret(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (!isOAuthEncryptionConfigured()) {
    if (process.env.NODE_ENV === 'production') {
      throw new AppError('DEPENDENCY_UNAVAILABLE', 'CREDENTIALS_ENC_KEY is required to store integration tokens in production.');
    }
    if (!warnedPlain) {
      warnedPlain = true;
      warn({ module: 'oauthCrypto', action: 'encryptSecret' }, 'CREDENTIALS_ENC_KEY is not set: OAuth tokens are stored unencrypted (development only).');
    }
    return `${PLAIN_PREFIX}${text}`;
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(':');
}

/**
 * @param {string|null|undefined} stored
 * @returns {string|null}
 * @throws {Error} when the value was encrypted with another key or is malformed
 */
export function decryptSecret(stored) {
  if (stored === null || stored === undefined || stored === '') return null;
  const text = String(stored);
  if (text.startsWith(PLAIN_PREFIX)) return text.slice(PLAIN_PREFIX.length);
  const [version, iv, tag, ciphertext] = text.split(':');
  if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
    throw new Error('Stored credential has an unknown format');
  }
  if (!isOAuthEncryptionConfigured()) {
    throw new Error('Stored credential is encrypted but CREDENTIALS_ENC_KEY is not set');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}
