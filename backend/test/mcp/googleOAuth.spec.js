import axios from 'axios';
import sinon from 'sinon';
import settingsService from '../../src/services/settingsService.js';
import databaseService from '../../src/db/postgres.js';
import { forgetConnections } from '../../src/mcp/oauthStore.js';
import { stubOAuthStoreDb } from '../mocks/oauthStoreDb.js';
import { startGoogleOAuthFlow, completeGoogleOAuthFlow, getGoogleOAuthStatus, disconnectGoogleOAuth } from '../../src/mcp/googleOAuth.js';
import { getGoogleOAuthAccess, importGoogleOAuthClientFromEnv, saveGoogleOAuthClient } from '../../src/mcp/googleOAuthProvider.js';
import { generateCodeChallenge } from '../../src/mcp/oauthShared.js';
import { googleCalendarClient } from '../../src/integrations/clients/GoogleCalendarClient.js';

const stateFrom = (url) => new URL(url).searchParams.get('state');
const form = (body) => Object.fromEntries(new URLSearchParams(body));

describe('Google Calendar OAuth', () => {
  let db;
  let savedEnv;
  let settings;

  beforeEach(async () => {
    savedEnv = { ...process.env };
    for (const k of ['GOOGLE_OAUTH_SCOPE', 'GOOGLE_OAUTH_REDIRECT_URL']) delete process.env[k];
    // Never used at runtime: only importGoogleOAuthClientFromEnv may read them.
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'env-id';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'env-secret';
    db = stubOAuthStoreDb(sinon);
    await saveGoogleOAuthClient({ clientId: 'g-id.apps.googleusercontent.com', clientSecret: 'g-secret' });
    settings = { mcp: { googleCalendar: { calendarId: 'primary' } } };
    sinon.stub(settingsService, 'getCachedSettings').callsFake(() => settings);
  });

  afterEach(() => {
    sinon.restore();
    process.env = savedEnv;
  });

  it('starts code + PKCE with offline access and the read-only Calendar scope', async () => {
    const start = await startGoogleOAuthFlow();
    expect(start.status).toBe('redirect_required');
    const url = new URL(start.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/calendar.readonly');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:4000/api/v1/mcp/google/oauth/callback');
  });

  it('fails with a setup message when no Google OAuth client is stored, even with one in .env', async () => {
    db.credentials.clear();
    forgetConnections();
    await expectAsync(startGoogleOAuthFlow()).toBeRejectedWithError(/GOOGLE_OAUTH_CLIENT_ID/);
  });

  it('imports the client from .env once, encrypted, and never over a stored one', async () => {
    expect(await importGoogleOAuthClientFromEnv()).toBeFalse();
    expect(db.tokens('google_client').client_id).toBe('g-id.apps.googleusercontent.com');
    db.credentials.clear();
    forgetConnections();
    expect(await importGoogleOAuthClientFromEnv()).toBeTrue();
    expect(db.tokens('google_client')).toEqual(jasmine.objectContaining({ client_id: 'env-id', access_token: 'env-secret' }));
    expect(JSON.stringify(db.credentials.get('google_client'))).not.toContain('env-secret');
  });

  it('exchanges the code with the verifier and stores tokens without the id_token', async () => {
    const start = await startGoogleOAuthFlow();
    const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'ya29.live', refresh_token: '1//rt', expires_in: 3599, scope: 'calendar.readonly', id_token: 'jwt' } });
    const done = await completeGoogleOAuthFlow('code-1', stateFrom(start.authorizationUrl));
    expect(done.status).toBe('authorized');
    const body = form(post.firstCall.args[1]);
    expect(post.firstCall.args[0]).toBe('https://oauth2.googleapis.com/token');
    expect(body.code).toBe('code-1');
    expect(body.client_secret).toBe('g-secret');
    expect(generateCodeChallenge(body.code_verifier)).toBe(new URL(start.authorizationUrl).searchParams.get('code_challenge'));
    expect(db.tokens('google').access_token).toBe('ya29.live');
    expect(db.tokens('google').id_token).toBeUndefined();
    expect((await getGoogleOAuthStatus()).mode).toBe('oauth');
  });

  it('refreshes an expired token and keeps the refresh token', async () => {
    db.seed('google', { access_token: 'old', refresh_token: '1//rt', expires_at: Date.now() - 1000 });
    const post = sinon.stub(axios, 'post').resolves({ data: { access_token: 'ya29.fresh', expires_in: 3599 } });
    expect(await getGoogleOAuthAccess()).toEqual({ status: 'connected', accessToken: 'ya29.fresh' });
    expect(form(post.firstCall.args[1])).toEqual(jasmine.objectContaining({ grant_type: 'refresh_token', refresh_token: '1//rt' }));
    expect(db.tokens('google').refresh_token).toBe('1//rt');
  });

  it('reads the connection from the database once, until it changes', async () => {
    db.seed('google', { access_token: 'ya29.live' });
    databaseService.getIntegrationCredential.resetHistory();
    await getGoogleOAuthAccess();
    expect(await getGoogleOAuthAccess()).toEqual({ status: 'connected', accessToken: 'ya29.live' });
    expect(databaseService.getIntegrationCredential.callCount).toBe(1);

    db.credentials.delete('google'); // disconnected in another process, which reports it
    forgetConnections('google');
    expect((await getGoogleOAuthAccess()).status).toBe('disconnected');
  });

  it('Calendar reads use the OAuth token when no API key is set', async () => {
    db.seed('google', { access_token: 'ya29.live' });
    const http = { get: sinon.stub().resolves({ data: { items: [{ id: 'e1' }] } }) };
    const create = sinon.stub(googleCalendarClient, 'createAxiosInstance').returns(http);
    expect(await googleCalendarClient.getEvents('primary')).toEqual([{ id: 'e1' }]);
    expect(create.firstCall.args[0]).toEqual({ Authorization: 'Bearer ya29.live' });
    expect(http.get.firstCall.args[1].params.key).toBeUndefined();
  });

  it('an API key saved in settings still wins over the OAuth connection', async () => {
    settings.mcp.googleCalendar.apiKey = 'AIza-key';
    db.seed('google', { access_token: 'ya29.live' });
    const http = { get: sinon.stub().resolves({ data: { items: [] } }) };
    const create = sinon.stub(googleCalendarClient, 'createAxiosInstance').returns(http);
    await googleCalendarClient.getEvents('primary');
    expect(create.firstCall.args[0]).toEqual({});
    expect(http.get.firstCall.args[1].params.key).toBe('AIza-key');
  });

  it('disconnect revokes the grant at Google and forgets the tokens', async () => {
    db.seed('google', { access_token: 'ya29.live', refresh_token: '1//rt' });
    const post = sinon.stub(axios, 'post').resolves({ status: 200 });
    const res = await disconnectGoogleOAuth();
    expect(res.revokedAtProvider).toBeTrue();
    expect(post.firstCall.args[0]).toBe('https://oauth2.googleapis.com/revoke');
    expect(form(post.firstCall.args[1])).toEqual({ token: '1//rt' });
    expect(db.tokens('google')).toBeNull();
  });

  it('disconnect still clears local tokens when Google rejects the revoke', async () => {
    db.seed('google', { access_token: 'ya29.live' });
    sinon.stub(axios, 'post').rejects(Object.assign(new Error('bad'), { response: { status: 400, data: { error: 'invalid_token' } } }));
    const res = await disconnectGoogleOAuth();
    expect(res.revokedAtProvider).toBeFalse();
    expect(db.tokens('google')).toBeNull();
  });
});
