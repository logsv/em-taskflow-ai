import settingsService from '../../src/services/settingsService.js';
import identityService, { isBotAccount, mergeRosterEntries } from '../../src/services/identityService.js';
import databaseService from '../../src/db/postgres.js';
import { reconcileAndPersistTeamActivity } from '../../src/temporal/activities.js';

const OWNER = { id: 'mem_owner', displayName: 'Priya Natarajan', email: 'priya@corp.io', githubUsername: 'priyan', aliases: ['Priya'], currentLevel: 'M1_EM' };

describe('Roster merge', () => {
  it('recognises bots by login, type or email, but not a person who shares the name', () => {
    expect(['claude', 'Copilot', 'dependabot[bot]'].every((login) => isBotAccount({ login }))).toBe(true);
    expect(isBotAccount({ login: 'ci-runner', type: 'Bot' })).toBe(true);
    expect(isBotAccount({ email: 'noreply@anthropic.com' })).toBe(true);
    expect(isBotAccount({ login: 'claude-dubois', email: 'claude@corp.io' })).toBe(false);
    expect(mergeRosterEntries([{ displayName: 'Claude', email: 'claude@corp.io' }]).length).toBe(1);
  });

  it('matches a GitHub login to the stored person instead of adding a second one', () => {
    const res = mergeRosterEntries([{ displayName: 'priyan', githubUsername: 'PriyaN', aliases: ['priyan'] }], [OWNER]);
    expect(res.length).toBe(1);
    expect(res[0]).toEqual(jasmine.objectContaining({ id: 'mem_owner', displayName: 'Priya Natarajan', currentLevel: 'M1_EM' }));
    expect(res[0].aliases).toEqual(['Priya', 'priyan']);
  });

  it('prefers the full profile over an old duplicate and leaves the duplicate alone', () => {
    const duplicate = { id: 'mem_priyan', displayName: 'priyan', githubUsername: 'priyan', aliases: [] };
    const res = mergeRosterEntries([{ displayName: 'priyan', githubUsername: 'priyan' }], [duplicate, OWNER]);
    expect(res.map((m) => m.id)).toEqual(['mem_owner']);
  });

  it('joins two finds once a third one links them', () => {
    const res = mergeRosterEntries([
      { displayName: 'Sam Okafor', email: 'sam@corp.io' },
      { displayName: 'sokafor', githubUsername: 'sokafor' },
      { displayName: 'sokafor', githubUsername: 'sokafor', email: 'sam@corp.io' },
    ]);
    expect(res.length).toBe(1);
    expect(res[0]).toEqual(jasmine.objectContaining({ displayName: 'Sam Okafor', email: 'sam@corp.io', githubUsername: 'sokafor' }));
  });

  it('keeps two people with the same name apart when their accounts differ', () => {
    const res = mergeRosterEntries([
      { displayName: 'Wei Chen', email: 'wei.chen@corp.io' },
      { displayName: 'Wei Chen', email: 'wei.chen2@corp.io' },
    ]);
    expect(res.length).toBe(2);
  });

  it('never adds a meeting attendee, and only fills in a known member', () => {
    const calendar = (email, displayName) => ({ displayName, email, gcalEmail: email, calendarOnly: true });
    const res = mergeRosterEntries([calendar('recruiter@other.com', 'Pat'), calendar('x@other.com', 'Priya Natarajan'), calendar('priya@corp.io', 'Priya')], [OWNER]);
    expect(res.length).toBe(1);
    expect(res[0]).toEqual(jasmine.objectContaining({ id: 'mem_owner', email: 'priya@corp.io', gcalEmail: 'priya@corp.io' }));
    expect(mergeRosterEntries([calendar('recruiter@other.com', 'Pat')])).toEqual([]);
  });
});

describe('Team sync', () => {
  const ENV = ['GOOGLE_CALENDAR_ID', 'PRIMARY_ADMIN_EMAIL', 'JIRA_USER_EMAIL', 'GITHUB_OWNER', 'PRIMARY_ADMIN_NAME', 'EM_LEAD_NAME', 'JIRA_ACCOUNT_ID'];
  let saved;
  let upsert;
  beforeEach(() => {
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    ENV.forEach((k) => delete process.env[k]);
    upsert = spyOn(databaseService, 'upsertTeamMember').and.callFake(async (m) => m);
  });
  afterEach(() => ENV.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

  it('saves the owner once, without an assumed level, target or tenure', async () => {
    process.env.PRIMARY_ADMIN_EMAIL = 'lee@startup.io';
    spyOn(settingsService, 'initialize').and.resolveTo({ mcp: { github: { owner: 'leek' } } });
    spyOn(databaseService, 'getTeamMembers').and.resolveTo([]);
    const res = await reconcileAndPersistTeamActivity({ harvestResults: [
      { source: 'github', members: [{ displayName: 'leek', githubUsername: 'leek' }, { displayName: 'claude', githubUsername: 'claude' }] },
      { source: 'gcal', members: [{ displayName: 'Pat', email: 'pat@other.com', calendarOnly: true }] },
    ] });
    expect(res.persistedCount).toBe(1);
    const owner = upsert.calls.mostRecent().args[0];
    expect(owner).toEqual(jasmine.objectContaining({ email: 'lee@startup.io', githubUsername: 'leek' }));
    expect([owner.currentLevel, owner.targetLevel, owner.tenureMonths].every((v) => v === null || v === undefined)).toBe(true);
  });

  it('gives different ids to new people who share a name', async () => {
    spyOn(databaseService, 'getTeamMembers').and.resolveTo([]);
    const res = await reconcileAndPersistTeamActivity({ harvestResults: [{ members: [
      { displayName: 'Wei Chen', githubUsername: 'wei1' }, { displayName: 'Wei Chen', githubUsername: 'wei2' },
    ] }] });
    expect(new Set(res.members.map((m) => m.id)).size).toBe(2);
  });

  it('updates the stored person in the admin discovery path too', async () => {
    Object.assign(process.env, { PRIMARY_ADMIN_EMAIL: 'priya@corp.io' });
    spyOn(databaseService, 'purgeMockTeamMembers').and.resolveTo(true);
    spyOn(databaseService, 'getTeamMembers').and.resolveTo([OWNER]);
    await identityService.autoDiscoverAndSync();
    const saves = upsert.calls.allArgs().map(([m]) => m).filter((m) => m.email === 'priya@corp.io');
    expect(saves.map((m) => m.id)).toEqual(['mem_owner']);
    expect(saves[0].targetLevel).toBeFalsy();
  });
});
