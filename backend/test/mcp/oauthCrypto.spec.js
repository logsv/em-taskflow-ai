import sinon from 'sinon';
import { config } from '../../src/config.js';
import { encryptSecret, decryptSecret } from '../../src/mcp/oauthCrypto.js';

describe('oauthCrypto', () => {
  let savedEnv;

  beforeEach(() => { savedEnv = process.env.NODE_ENV; });
  afterEach(() => {
    sinon.restore();
    process.env.NODE_ENV = savedEnv;
  });

  const withKey = (key) => sinon.stub(config.credentials, 'encryptionKey').value(key);

  it('round-trips a token with a key and never stores the plain value', () => {
    withKey('k'.repeat(32));
    const stored = encryptSecret('gho_secret_token');
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain('gho_secret_token');
    expect(decryptSecret(stored)).toBe('gho_secret_token');
    expect(encryptSecret('gho_secret_token')).not.toBe(stored); // random IV
  });

  it('fails to decrypt with a different key instead of returning garbage', () => {
    withKey('a'.repeat(32));
    const stored = encryptSecret('token');
    sinon.restore();
    withKey('b'.repeat(32));
    expect(() => decryptSecret(stored)).toThrow();
  });

  it('stores plain values only outside production when no key is set, and reads them after a key is added', () => {
    withKey(undefined);
    const stored = encryptSecret('dev-token');
    expect(stored).toBe('plain:dev-token');
    sinon.restore();
    withKey('k'.repeat(32));
    expect(decryptSecret(stored)).toBe('dev-token');
  });

  it('refuses to store a token in production without a key', () => {
    withKey(undefined);
    process.env.NODE_ENV = 'production';
    expect(() => encryptSecret('t')).toThrowError(/CREDENTIALS_ENC_KEY/);
  });

  it('passes empty values through as null', () => {
    expect(encryptSecret(null)).toBeNull();
    expect(decryptSecret('')).toBeNull();
  });
});
