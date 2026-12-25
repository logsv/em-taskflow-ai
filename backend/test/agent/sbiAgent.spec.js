import { sbiFeedbackTool, createSbiAgent } from '../../src/agent/sbiAgent.js';
import databaseService from '../../src/db/postgres.js';
import identityService from '../../src/services/identityService.js';

const ROSTER = [
  { id: 'mem_alex', displayName: 'Alex Williams', githubUsername: 'alexw', aliases: ['eng_alex'] },
  { id: 'mem_john', displayName: 'John Park', aliases: ['eng_john'] },
  { id: 'mem_sarah', displayName: 'Sarah Chen', aliases: ['eng_sarah'] },
  { id: 'mem_vikas', displayName: 'Vikas Rao', aliases: ['eng_vikas'] },
];

describe('sbiAgent & format_sbi_feedback Tool Harness', () => {
  beforeEach(async () => {
    databaseService.inMemorySbiRecords = [];
    spyOn(identityService, 'getAllMembers').and.resolveTo(ROSTER);
  });

  describe('when nobody on the roster is meant', () => {
    let save;
    beforeEach(() => { save = spyOn(databaseService, 'saveSbiRecord').and.resolveTo({}); });

    it('asks which engineer, names the team and saves nothing', async () => {
      const res = await sbiFeedbackTool.invoke({ sources: ['default'], raw_draft: 'Draft constructive SBI feedback for the on-call lead' });
      expect(res.data.status).toBe('NEEDS_ENGINEER');
      expect(res.data.data_availability).toBe('engineer_not_specified');
      expect(res.data.summary).toContain('Alex Williams');
      expect(save).not.toHaveBeenCalled();
    });

    it('does not swap an unknown name for someone mentioned in the notes', async () => {
      const res = await sbiFeedbackTool.invoke({ sources: ['default'], engineer_id: 'Zed', raw_draft: 'Zed helped Alex' });
      expect(res.data.data_availability).toBe('engineer_not_in_roster');
      expect(res.data.summary).toContain('"Zed" is not in the team roster');
      expect(save).not.toHaveBeenCalled();
    });

    it('never searches GitHub with a name that has no account on the roster', async () => {
      expect(await sbiFeedbackTool.mcpExecutors.github({ engineer_id: 'Zed' })).toBeNull();
      expect(await sbiFeedbackTool.mcpExecutors.github({ engineer_id: 'eng_john' })).toBeNull();
    });
  });

  it('does not save a request that holds no observation as feedback', async () => {
    const save = spyOn(databaseService, 'saveSbiRecord').and.resolveTo({});
    const res = await sbiFeedbackTool.invoke({ sources: ['default'], engineer_id: 'Alex', raw_draft: 'Check open PRs and draft SBI feedback for Alex' });
    expect(res.data.structured_feedback.behavior).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it('reports a failed live source as unavailable, not as a saved snapshot', async () => {
    for (const source of ['github', 'jira', 'notion', 'slack']) {
      expect(await sbiFeedbackTool.dbCacheFallback(source, { engineer_id: 'Alex' }))
        .toEqual(jasmine.objectContaining({ data_source: 'none', data_availability: 'live_data_unavailable' }));
    }
  });

  it('should format unstructured manager notes into Situation, Behavior, Impact, and Growth Action', async () => {
    const res = await sbiFeedbackTool.invoke({
      engineer_id: 'eng_alex',
      raw_draft: 'Alex merged PR #402 without peer review signoff and it caused a 35-minute auth outage',
      context_type: '1on1_meeting',
      recipient_role: 'Senior Backend Engineer',
    });

    expect(res.status).toBe('SUCCESS');
    expect(res.name).toBe('format_sbi_feedback');
    expect(res.data.mode).toBe('ANALYZE');
    expect(res.data.structured_feedback).toBeDefined();
    expect(res.data.structured_feedback.situation).toBeDefined();
    expect(res.data.structured_feedback.behavior).toBeDefined();
    expect(res.data.structured_feedback.impact).toBeDefined();
    expect(res.data.structured_feedback.action_plan).toBeDefined();
    expect(res.data.summary).toContain('Situation-Behavior-Impact (SBI) Feedback');
  });

  it('should eliminate subjective adjectives (lazy, careless, abrasive) and anchor to observable facts', async () => {
    const res = await sbiFeedbackTool.invoke({
      engineer_id: 'eng_john',
      raw_draft: 'John was lazy and careless in standup and acted abrasive when questioned',
      feedback_type: 'CONSTRUCTIVE_COACHING',
    });

    expect(res.status).toBe('SUCCESS');
    // No invented objectivity score; the labels are reported and the manager is asked for facts.
    expect(res.data.objectivity_audit.tone_objectivity_score).toBeNull();
    expect(res.data.objectivity_audit.bias_risk).toBe('LABELS_REMOVED');
    expect(res.data.objectivity_audit.eliminated_terms).toEqual(jasmine.arrayContaining(['lazy', 'careless', 'abrasive']));
    expect(res.data.talking_script).toBeNull();
    // Ensure toxic adjectives are scrubbed
    expect(res.data.structured_feedback.behavior).not.toContain('lazy');
    expect(res.data.structured_feedback.behavior).not.toContain('careless');
    expect(res.data.structured_feedback.behavior).not.toContain('abrasive');
    expect(res.data.objectivity_audit.eliminated_terms.length).toBeGreaterThan(0);
  });

  it('should generate empathetic 1-on-1 manager talking scripts for constructive feedback', async () => {
    const res = await sbiFeedbackTool.invoke({
      engineer_id: 'eng_sarah',
      raw_draft: 'Sarah missed the database migration deadline',
      feedback_type: 'CONSTRUCTIVE_COACHING',
    });

    expect(res.status).toBe('SUCCESS');
    expect(res.data.talking_script).toBeDefined();
    expect(res.data.talking_script).toContain('Sarah Chen');
    expect(res.data.talking_script).toContain('How can I support you');
  });

  it('splits the notes into situation, behaviour and impact without inventing any of them', async () => {
    const res = await sbiFeedbackTool.invoke({
      sources: ['default'],
      engineer_id: 'Alex',
      raw_draft: 'During the Sprint 14 release, Alex merged PR #402 without peer review signoff, which caused a 35-minute auth outage.',
    });
    const fb = res.data.structured_feedback;
    expect(fb.situation).toBe('During the Sprint 14 release');
    expect(fb.behavior).toBe('you merged PR #402 without peer review signoff');
    expect(fb.impact).toBe('a 35-minute auth outage');
    expect(fb.action_plan).toBeNull();
    expect(res.data.talking_script).toContain('When you merged PR #402 without peer review signoff, that led to a 35-minute auth outage');
  });

  it('marks missing parts instead of filling them in', async () => {
    const res = await sbiFeedbackTool.invoke({ sources: ['default'], engineer_id: 'Alex', raw_draft: 'Draft SBI feedback about missed reviews' });
    expect(res.data.structured_feedback.behavior).toBe('missed reviews');
    expect(res.data.structured_feedback.impact).toBeNull();
    expect(res.data.missing_parts).toEqual(['situation', 'impact']);
    expect(res.data.summary).toContain('Not in your notes');
    expect(res.data.summary).not.toContain('outage');
  });

  it('should format positive praise feedback with tech talk or leadership growth step', async () => {
    const res = await sbiFeedbackTool.invoke({
      engineer_id: 'eng_vikas',
      situation: 'During the high-traffic flash sale architecture rollout',
      behavior: 'Engineered an asynchronous Redis semantic caching pipeline',
      impact: 'Reduced P99 API latency by 60% with zero downtime',
      feedback_type: 'POSITIVE_PRAISE',
    });

    expect(res.status).toBe('SUCCESS');
    expect(res.data.feedback_type).toBe('POSITIVE_PRAISE');
    expect(res.data.talking_script).toContain('Thank you');
    expect(res.data.structured_feedback.impact).toContain('Reduced P99 API latency');
  });

  it('should retrieve historical feedback records in LIST_RAW mode', async () => {
    // First, save a record
    await sbiFeedbackTool.invoke({
      engineer_id: 'eng_alex',
      raw_draft: 'Excellent delivery on Q3 microservices refactor',
      feedback_type: 'POSITIVE_PRAISE',
    });

    // Retrieve via LIST_RAW
    const listRes = await sbiFeedbackTool.invoke({
      engineer_id: 'eng_alex',
      mode: 'LIST_RAW',
    });

    expect(listRes.status).toBe('SUCCESS');
    expect(listRes.data.mode).toBe('LIST_RAW');
    expect(listRes.data.totalRecords).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(listRes.data.items)).toBe(true);
  });

  it('renders PR and ticket references as plain codes when no repo or Jira URL is configured', async () => {
    const saved = { repo: process.env.GITHUB_REPO, jira: process.env.JIRA_BASE_URL };
    delete process.env.GITHUB_REPO;
    delete process.env.JIRA_BASE_URL;
    try {
      const res = await sbiFeedbackTool.invoke({
        sources: ['default'],
        engineer_id: 'Alex Williams',
        raw_draft: 'Alex turned around PR reviews quickly on PR #402 and resolved incident ENG-104',
        feedback_type: 'POSITIVE_PRAISE',
      });
      expect(res.data.summary).not.toContain('company/repo');
      expect(res.data.summary).not.toContain('your-company.atlassian.net');
    } finally {
      if (saved.repo !== undefined) process.env.GITHUB_REPO = saved.repo;
      if (saved.jira !== undefined) process.env.JIRA_BASE_URL = saved.jira;
    }
  });

  it('should execute multi-source executors including GitHub, Jira, and Notion context', async () => {
    process.env.GITHUB_REPO = process.env.GITHUB_REPO || 'acme/payments';
    process.env.JIRA_BASE_URL = process.env.JIRA_BASE_URL || 'https://acme.atlassian.net';
    const res = await sbiFeedbackTool.invoke({
      sources: ['default', 'github', 'jira', 'notion'],
      engineer_id: 'Alex Williams',
      raw_draft: 'Alex turned around PR reviews quickly on PR #402 and resolved incident ENG-104',
      feedback_type: 'POSITIVE_PRAISE',
    });

    expect(res.status).toBe('SUCCESS');
    expect(res.data.summary).toContain('[PR #402]');
    expect(res.data.summary).toContain('/pull/402');
    expect(res.data.summary).toContain('[ENG-104]');
    expect(res.data.summary).toContain('/browse/ENG-104');
  });

  it('should fall back to PostgreSQL database profile when external MCP APIs time out', async () => {
    spyOn(databaseService, 'getSbiRecords').and.resolveTo([]);
    const fallback = await sbiFeedbackTool.dbCacheFallback('postgres_sbi', { engineer_id: 'eng_alex' });
    // With no stored record nothing is invented.
    expect(fallback.situation).toBeNull();
    expect(fallback.behavior).toBeNull();
    expect(fallback.is_cached).toBe(true);
    expect(fallback.data_source).toContain('postgres');
  });

  it('should create sbiAgent with custom or default tools', () => {
    const agent = createSbiAgent();
    expect(agent).toBeDefined();
  });
});
