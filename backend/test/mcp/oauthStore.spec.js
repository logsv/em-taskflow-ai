import sinon from 'sinon';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import { oauthStore } from '../../src/mcp/oauthStore.js';

describe('oauthStore (encrypted OAuth storage)', () => {
  let db;

  beforeEach(() => { db = stubOAuthStoreDb(sinon); });
  afterEach(() => sinon.restore());

  it('stores tokens encrypted and returns them with expiry and provider fields', async () => {
    await oauthStore.saveTokens('notion', { access_token: 'ntn_secret', refresh_token: 'rt_secret', expires_at: 1_900_000_000_000, workspace_name: 'Acme' });
    expect(JSON.stringify(db.credentials.get('notion'))).not.toContain('ntn_secret');
    expect(await oauthStore.getTokens('notion')).toEqual(jasmine.objectContaining({ access_token: 'ntn_secret', refresh_token: 'rt_secret', expires_at: 1_900_000_000_000, workspace_name: 'Acme' }));
    expect(await oauthStore.getRecord('notion')).toEqual(jasmine.objectContaining({ status: 'connected', hasRefreshToken: true, account: { workspace_name: 'Acme' } }));
  });

  it('moves pre-005 user_preferences tokens in on first read, once', async () => {
    db.legacy.set('mcp.jira.oauth.tokens', { access_token: 'jira-legacy' });
    db.legacy.set('mcp.jira.oauth.accessibleResources', [{ id: 'cloud-1' }]);
    expect((await oauthStore.getTokens('jira')).access_token).toBe('jira-legacy');
    expect(await oauthStore.getResources('jira')).toEqual([{ id: 'cloud-1' }]);
    expect(db.legacy.size).toBe(0);
  });

  it('keeps resources and account fields when saving under the refresh lock', async () => {
    db.seed('jira', { access_token: 'old', refresh_token: 'r', workspace_name: 'Acme' }, { resources: [{ id: 'cloud-1' }] });
    const saved = await oauthStore.withRefreshLock('jira', (locked) => locked.saveTokens({ access_token: 'new', refresh_token: 'r2' }));
    expect(saved.access_token).toBe('new');
    expect(db.credentials.get('jira').resources).toEqual([{ id: 'cloud-1' }]);
    expect(db.tokens('jira').workspace_name).toBe('Acme');
  });

  it('marks a token it cannot decrypt as unusable instead of returning garbage', async () => {
    db.seed('github', { access_token: 'gho' });
    db.credentials.get('github').access_token_enc = 'v1:bad:bad:bad';
    expect(await oauthStore.getTokens('github')).toBeNull();
    expect(db.credentials.get('github')).toEqual(jasmine.objectContaining({ status: 'error', last_error: 'decrypt_failed' }));
    expect((await oauthStore.getRecord('github')).status).toBe('error');
  });

  it('takes a pending request once', async () => {
    await oauthStore.setPending('github', { state: 's', url: 'u', codeVerifier: 'v' });
    expect((await oauthStore.takePending('github')).codeVerifier).toBe('v');
    expect(await oauthStore.takePending('github')).toBeNull();
  });
});
