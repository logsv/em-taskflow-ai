import identityService from '../../src/services/identityService.js';
import databaseService from '../../src/db/postgres.js';
import googleCalendarClient from '../../src/integrations/clients/GoogleCalendarClient.js';
import { LangGraphAgentService } from '../../src/services/agentService.js';
import { peopleGrowthTool, normalizeLevel } from '../../src/agent/peopleAgent.js';
import { sbiFeedbackTool } from '../../src/agent/sbiAgent.js';
import { peopleOnRoster, buildTeam, runForTeam, peopleTeamReport, MAX_TEAM_MEMBERS } from '../../src/agent/teamReport.js';
import { composeFinalAnswer } from '../../src/agent/summaryAgent.js';

const ANA = { id: 'm_ana', displayName: 'Ana Diaz', email: 'ana@x.io', githubUsername: 'ana', currentLevel: 'L5_SENIOR', targetLevel: 'L6_STAFF', skills: { ARCH: 4 } };
const BEN = { id: 'm_ben', displayName: 'Ben Ode', email: 'ben@x.io', githubUsername: 'ben', skills: {} };
const CAREER_QUERY = 'Review 1-on-1 career progression notes and promotion readiness for our senior developer';
const newDecision = () => ({ reasons: [], toolsUsed: [], provenance: [] });
const plan = (...domains) => ({ domains, must_use_tools: true, allow_rag: false, confidence: 0.95 });

describe('Questions that name no engineer', () => {
  let service;
  beforeEach(() => {
    spyOn(identityService, 'getAllMembers').and.resolveTo([ANA, BEN]);
    spyOn(identityService, 'getOwnerMember').and.resolveTo(null);
    service = new LangGraphAgentService();
  });

  describe('people', () => {
    it('reports on everyone on the roster and asks nothing', async () => {
      const decision = newDecision();
      const res = await service.runRequiredDomainRecovery(CAREER_QUERY, plan('people'), decision, {});

      expect(res.answer).toContain('| **Ana Diaz** | L5 SENIOR → L6 STAFF |');
      expect(res.answer).toContain('| **Ben Ode** | not recorded → not recorded | not assessed |');
      expect(res.answer).toContain('Recorded as senior: Ana Diaz');
      expect(res.answer).not.toContain('Which engineer');
      expect(decision.reasons).toContain('engineer_defaulted_to_team:2');
      expect(decision.pendingRequest).toBeUndefined();
      expect(decision.focusEngineer).toBeUndefined();
    });

    it('still reports on one person when one is named', async () => {
      const res = await service.runRequiredDomainRecovery('career growth for Ana Diaz', plan('people'), newDecision(), {});
      expect(res.answer).toContain('Promotion Readiness Scorecard: Ana Diaz');
      expect(res.answer).not.toContain('Ben Ode');
    });

    it('asks when the question means one person the roster cannot identify', async () => {
      for (const query of ['career growth for Priya', 'career notes for him', 'How is my career growth tracking?', "Check team member Alex's 1-on-1 cadence"]) {
        const decision = newDecision();
        const res = await service.runRequiredDomainRecovery(query, plan('people'), decision, {});
        expect(res.answer).withContext(query).toContain('Which engineer do you mean?');
        expect(decision.pendingRequest?.missing).withContext(query).toEqual(['engineer']);
      }
    });

    it('asks when the roster is empty', async () => {
      identityService.getAllMembers.and.resolveTo([]);
      const res = await service.runRequiredDomainRecovery(CAREER_QUERY, plan('people'), newDecision(), {});
      expect(res.answer).toContain('No engineer was specified.');
    });
  });

  describe('SBI feedback', () => {
    let save;
    beforeEach(() => {
      save = spyOn(databaseService, 'saveSbiRecord').and.resolveTo({});
      spyOn(databaseService, 'getSbiRecords').and.callFake(async (id) => (id === 'm_ana' ? [{ created_at: '2026-11-02T10:00:00Z' }] : []));
    });

    it('lists what is known for each person and saves nothing', async () => {
      const res = await service.runRequiredDomainRecovery('Draft SBI feedback for the on-call lead', plan('sbi'), newDecision(), {});
      expect(res.answer).toContain('#### Ana Diaz');
      expect(res.answer).toContain('1 saved, latest 2026-11-02');
      expect(res.answer).toContain('#### Ben Ode');
      expect(res.answer).toContain('Your observation');
      expect(save).not.toHaveBeenCalled();
    });

    it('asks who is meant when the request says what someone did', async () => {
      const res = await service.runRequiredDomainRecovery('Draft SBI feedback for an engineer who missed the migration deadline', plan('sbi'), newDecision(), {});
      expect(res.answer).toContain('Which engineer do you mean?');
      expect(save).not.toHaveBeenCalled();
    });
  });
});

describe('Team for a question', () => {
  it('shows records that share an account as one person, keeping the fuller one', () => {
    const handle = { id: 'm_handle', displayName: 'ana', githubUsername: 'ANA' };
    const people = peopleOnRoster([handle, ANA, BEN]);
    expect(people.map((p) => p.member.id)).toEqual(['m_ana', 'm_ben']);
    expect(buildTeam([handle, ANA, BEN]).notes.join(' ')).toContain('ana and Ana Diaz share an account');
  });

  it('says so when nobody has the level asked for', () => {
    expect(buildTeam([BEN], 'for our senior developer').notes).toEqual(['No one on the roster is recorded as senior, so this covers everyone.']);
  });

  it('limits a large team and says how many are shown', () => {
    const many = Array.from({ length: MAX_TEAM_MEMBERS + 3 }, (_, i) => ({ id: `m${i}`, displayName: `Person ${i}` }));
    const team = buildTeam(many);
    expect(team.people.length).toBe(MAX_TEAM_MEMBERS);
    expect(team.notes.join(' ')).toContain(`Showing ${MAX_TEAM_MEMBERS} of ${many.length} people`);
  });

  it("shows one person's failure without losing the others", async () => {
    spyOn(identityService, 'getOwnerMember').and.resolveTo(null);
    const tool = { name: 't', invoke: async ({ engineer_id: id }) => { if (id === 'm_ben') throw new Error('down'); return { status: 'SUCCESS', data: {} }; } };
    const res = await runForTeam({ tool, args: {}, report: peopleTeamReport, team: buildTeam([ANA, BEN]), timeoutMs: 1000 });
    expect(res.status).toBe('SUCCESS');
    expect(res.data.summary).toContain('| **Ben Ode** | could not be read');
    expect(res.data.summary).toContain('| **Ana Diaz** | L5 SENIOR');
  });

  it('counts only two-person meetings between the owner and that engineer', async () => {
    spyOn(identityService, 'getOwnerMember').and.resolveTo({ id: 'm_owner', email: 'me@x.io' });
    const meeting = (...attendees) => ({ attendees });
    const events = [meeting('me@x.io', 'ana@x.io'), meeting('ana@x.io', 'ben@x.io'), meeting('me@x.io', 'ana@x.io', 'ben@x.io')];
    const [person] = buildTeam([ANA]).people;
    const report = await peopleTeamReport([{ ...person, status: 'SUCCESS', data: { today_schedule: events, weekly_meeting_hours: 1.5 } }], { notes: [] });
    expect(report.team_members[0].one_on_ones).toBe(1);
    expect(report.summary).toContain('| 1.5 h | 1 |');
  });

  it('is shown as written, before any composed text', async () => {
    const evidence = [{ domain: 'people', tool: 'p', data: { team_members: [], summary: 'TEAM REPORT' } }];
    const llm = jasmine.createSpy('llm').and.resolveTo({ value: { headline: 'SOP', answer: 'Nothing to check.', key_findings: [], risks: [], decisions_needed: [], next_steps: [] }, attempts: 1 });
    const only = { selectedPath: 'capability-pipeline', reasons: [] };
    expect(await composeFinalAnswer({ query: 'q', draft: 'TEAM REPORT', evidence, decision: only, llm })).toBe('TEAM REPORT');
    expect(only.summaryAgent.reason).toBe('team_report');
    expect(llm).not.toHaveBeenCalled();

    const both = await composeFinalAnswer({ query: 'q', draft: 'TEAM REPORT\n\nSOP DRAFT', evidence: [...evidence, { domain: 'sop', tool: 's', data: { summary: 'SOP DRAFT' } }], decision: { selectedPath: 'capability-pipeline', reasons: [] }, llm });
    expect(both.indexOf('TEAM REPORT')).toBe(0);
    expect(both).toContain('Nothing to check.');
    // The model is not given the team report, so it cannot repeat or change it.
    const prompt = llm.calls.mostRecent().args[0].messages[1].content;
    expect(prompt).toContain('SOP DRAFT');
    expect(prompt).not.toContain('TEAM REPORT');
  });
});

describe('Roster data the tools read for one person', () => {
  it("never shows the owner's calendar as that of an engineer without one", async () => {
    spyOn(identityService, 'getAllMembers').and.resolveTo([{ id: 'm_cy', displayName: 'Cy Lund' }]);
    const getEvents = spyOn(googleCalendarClient, 'getEvents').and.resolveTo([{ id: 'e', summary: 'Mine', start: { dateTime: '2026-12-23T07:00:00Z' }, end: { dateTime: '2026-12-23T08:00:00Z' } }]);
    expect(await peopleGrowthTool.mcpExecutors.googleCalendar({ engineer_id: 'm_cy' })).toBeNull();
    expect(getEvents).not.toHaveBeenCalled();
  });

  it('reads the older director level code as the current one', async () => {
    expect(normalizeLevel('M2_DIR')).toBe('M2_SENIOR_EM');
    spyOn(identityService, 'getAllMembers').and.resolveTo([{ id: 'm_em', displayName: 'Em Roy', currentLevel: 'M1_EM', targetLevel: 'M2_DIR', skills: { ARCH: 3 } }]);
    const { data } = await peopleGrowthTool.invoke({ engineer_id: 'm_em', sources: ['default'] });
    expect(data.target_level).toBe('M2_SENIOR_EM');
    expect(data.skill_matrix_gaps).toContain('Architecture & System Design (-1)');
  });

  it('tells a source with nothing apart from one that was not read', async () => {
    spyOn(identityService, 'getAllMembers').and.resolveTo([BEN]);
    const { data } = await sbiFeedbackTool.invoke({ engineer_id: 'm_ben', sources: ['default'] });
    expect(data.artifacts).toEqual({ pull_requests: null, tickets: null, notes: null });
  });
});
