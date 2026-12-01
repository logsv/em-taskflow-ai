import identityService from '../../src/services/identityService.js';
import settingsService from '../../src/services/settingsService.js';
import agentService, { isSelfReference } from '../../src/services/agentService.js';
import { ChatApplicationService } from '../../src/application/chat/ChatApplicationService.js';

const OWNER = { id: 'mem_owner', displayName: 'Priya Natarajan', email: 'priya@corp.io', githubUsername: 'priyan', aliases: [] };
const ROSTER = [
  OWNER,
  { id: 'mem_sam', displayName: 'Sam Okafor', email: 'sam@corp.io', githubUsername: 'sokafor', aliases: [] },
];

describe('Default person comes from the signed-in user, never a dummy', () => {
  const savedEnv = {};
  const ENV_KEYS = ['PRIMARY_ADMIN_EMAIL', 'GOOGLE_CALENDAR_ID', 'JIRA_USER_EMAIL', 'GITHUB_OWNER'];
  let savedRaw;

  beforeEach(() => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    savedRaw = settingsService.cachedRawSettings;
    settingsService.cachedRawSettings = { mcp: {} };
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
    settingsService.cachedRawSettings = savedRaw;
  });

  describe('identityService.getOwnerMember', () => {
    it('matches the owner on the configured email exactly', async () => {
      process.env.PRIMARY_ADMIN_EMAIL = 'Priya@Corp.io';
      expect((await identityService.getOwnerMember())?.id).toBe('mem_owner');
    });

    it('falls back to the configured GitHub owner', async () => {
      settingsService.cachedRawSettings = { mcp: { github: { owner: 'priyan' } } };
      expect((await identityService.getOwnerMember())?.id).toBe('mem_owner');
    });

    it('returns null when no owner identity is configured (never the first roster member)', async () => {
      expect(await identityService.getOwnerMember()).toBeNull();
    });

    it('returns null when the configured owner is not on the roster', async () => {
      process.env.PRIMARY_ADMIN_EMAIL = 'someone.else@corp.io';
      expect(await identityService.getOwnerMember()).toBeNull();
    });
  });

  describe('isSelfReference', () => {
    it('detects the asker as the subject, not "my team"', () => {
      expect(isSelfReference('How is my career growth tracking?')).toBe(true);
      expect(isSelfReference('Draft SBI feedback for me')).toBe(true);
      expect(isSelfReference('What is my team meeting load?')).toBe(false);
      expect(isSelfReference('Draft feedback for my direct report')).toBe(false);
      expect(isSelfReference('How is Sam doing?')).toBe(false);
    });
  });

  describe('agentService.resolveEngineerInput', () => {
    beforeEach(() => { process.env.PRIMARY_ADMIN_EMAIL = 'priya@corp.io'; });

    it('resolves "me" to the signed-in owner', async () => {
      const res = await agentService.resolveEngineerInput('How is my career growth tracking?', { signedInUser: { owner: true } });
      expect(res).toEqual({ engineer_id: 'mem_owner' });
    });

    it('returns no engineer for "me" when no one is signed in, so the tool asks who is meant', async () => {
      const res = await agentService.resolveEngineerInput('How is my career growth tracking?', {});
      expect(res).toEqual({});
    });

    it('does not look up an extracted "me" entity as a roster name', async () => {
      const spy = spyOn(identityService, 'resolveMember').and.callThrough();
      const res = await agentService.resolveEngineerInput('feedback for me', { entities: { person: 'me' } });
      expect(res).toEqual({});
      expect(spy).not.toHaveBeenCalledWith('me');
    });

    it('still resolves another named person when the question also says "my"', async () => {
      const res = await agentService.resolveEngineerInput('Prep my 1-on-1 with Sam Okafor', { signedInUser: { owner: true } });
      expect(res).toEqual({ engineer_id: 'mem_sam' });
    });
  });

  describe('ChatApplicationService', () => {
    it('passes the signed-in user to the agent and no "default_user" placeholder', async () => {
      const agent = { processQuery: jasmine.createSpy('processQuery').and.resolveTo({ answer: 'ok', sources: [], meta: {} }) };
      const service = new ChatApplicationService({
        agent,
        threadRepo: { ensureThread: async () => ({ id: 'th_1' }), updateThreadTitle: async () => null },
        messageRepo: { getThreadMessages: async () => [], saveMessage: async () => ({ id: 1 }) },
      });
      await service.processChat({ message: 'How is my growth?', sessionContext: { sessionId: 's1', signedInUser: { owner: true, method: 'cookie' } } });
      const opts = agent.processQuery.calls.mostRecent().args[1];
      expect(opts.signedInUser).toEqual({ owner: true, method: 'cookie' });
      expect(opts.userId).not.toBe('default_user');
    });
  });
});
