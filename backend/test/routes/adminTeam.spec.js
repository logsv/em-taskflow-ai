import identityService from '../../src/services/identityService.js';
import databaseService from '../../src/db/postgres.js';

describe('Admin Team Members Service & Identity Management', () => {
  let savedEnv;

  beforeEach(async () => {
    savedEnv = { ...process.env };
    databaseService.inMemoryTeamMembers = [];
    identityService.cachedMembers = [];
  });

  afterEach(async () => {
    databaseService.inMemoryTeamMembers = [];
    identityService.cachedMembers = [];
    process.env = savedEnv;
  });

  it('should auto-populate baseline when team roster is empty', async () => {
    const syncRes = await identityService.autoDiscoverAndSync({ seedFixtures: true });

    expect(syncRes.syncedCount).toBeGreaterThanOrEqual(3);
    const members = await identityService.getAllMembers();
    expect(members.length).toBeGreaterThanOrEqual(3);
    expect(members.some((m) => m.displayName === 'Alex Williams')).toBe(true);
    expect(members.some((m) => m.displayName === 'Sarah Chen')).toBe(true);
    expect(members.some((m) => m.displayName === 'Taylor Morgan')).toBe(true);
  });

  it('should create a new team member and persist in database', async () => {
    const saved = await databaseService.upsertTeamMember({
      displayName: 'Elena Rostova',
      email: 'elena.r@company.internal',
      aliases: ['Elena', 'elena-r'],
      githubUsername: 'elena-r',
      jiraEmail: 'elena.r@company.internal',
      currentLevel: 'L5_SENIOR',
      targetLevel: 'L6_STAFF',
      track: 'INDIVIDUAL_CONTRIBUTOR',
      tenureMonths: 24,
    });

    expect(saved).toBeDefined();
    expect(saved.displayName).toBe('Elena Rostova');
    expect(saved.githubUsername).toBe('elena-r');
    expect(saved.track).toBe('INDIVIDUAL_CONTRIBUTOR');

    const lookup = await identityService.resolveMember('Elena');
    expect(lookup).toBeDefined();
    expect(lookup.displayName).toBe('Elena Rostova');
    expect(lookup.githubUsername).toBe('elena-r');
  });

  it('should update existing member level and aliases', async () => {
    const saved = await databaseService.upsertTeamMember({
      id: 'mem_marcus',
      displayName: 'Marcus Brody',
      email: 'marcus.b@company.internal',
      currentLevel: 'L4_MID',
    });

    const updated = await databaseService.upsertTeamMember({
      id: saved.id,
      displayName: 'Marcus Brody',
      email: 'marcus.b@company.internal',
      currentLevel: 'L5_SENIOR',
      aliases: ['Marcus', 'mbrody', 'eng_marcus'],
    });

    expect(updated.currentLevel).toBe('L5_SENIOR');
    expect(updated.aliases).toContain('mbrody');

    const resolved = await identityService.resolveMember('mbrody');
    expect(resolved).toBeDefined();
    expect(resolved.displayName).toBe('Marcus Brody');
  });

  it('should remove a team member', async () => {
    const saved = await databaseService.upsertTeamMember({
      id: 'mem_temp_del',
      displayName: 'Temporary Dev',
      email: 'temp.dev@company.internal',
    });

    expect(await databaseService.getTeamMemberById('mem_temp_del')).toBeDefined();

    await databaseService.deleteTeamMember('mem_temp_del');
    expect(await databaseService.getTeamMemberById('mem_temp_del')).toBeNull();
  });
});

describe('Admin team sync runs on Temporal only (ADR-014)', () => {
  let request;

  beforeEach(async () => {
    const { default: express } = await import('express');
    const { default: supertest } = await import('supertest');
    const { default: adminRoutes } = await import('../../src/routes/admin/index.js');
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRoutes);
    request = supertest(app);
  });

  it('returns 503 instead of syncing in-process when Temporal is not running', async () => {
    const spy = spyOn(identityService, 'autoDiscoverAndSync').and.callThrough();
    const res = await request.post('/api/admin/team/sync');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(res.body.error).toContain('Temporal is not running');
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns the owner profile, or null when the owner is not known', async () => {
    const owner = spyOn(identityService, 'getOwnerMember').and.resolveTo({ id: 'mem_1', displayName: 'Priya', email: 'priya@corp.io' });
    expect((await request.get('/api/admin/team/owner')).body.owner).toEqual({ id: 'mem_1', displayName: 'Priya' });
    owner.and.resolveTo(null);
    const res = await request.get('/api/admin/team/owner');
    expect(res.status).toBe(200);
    expect(res.body.owner).toBeNull();
  });

  it('returns 503 for the sync status when Temporal is not running', async () => {
    const res = await request.get('/api/admin/team/sync/status');
    expect(res.status).toBe(503);
    expect(res.body.error).toContain('Temporal is not running');
  });
});
