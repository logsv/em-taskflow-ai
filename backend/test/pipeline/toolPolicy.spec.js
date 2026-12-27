import { checkToolPolicy } from '../../src/pipeline/toolPolicy.js';

describe('Tool policy', () => {
  it('passes when every planned domain was answered by its own tool', () => {
    for (const [domains, tools] of [
      [['jira'], ['jira_read']],
      [['dora', 'delivery'], ['calculate_dora_metrics', 'analyze_delivery_bottlenecks']],
      [['sop', 'critic'], ['query_sop_compliance', 'audit_em_report']],
    ]) {
      expect(checkToolPolicy(domains, tools)).withContext(domains.join()).toEqual({ violations: [], missingDomains: [], unexpectedDomains: [], invokedDomains: domains });
    }
  });

  it('names a planned domain no tool answered and a tool nobody planned', () => {
    const policy = checkToolPolicy(['jira', 'github'], ['jira_read', 'slack_read']);
    expect(policy.missingDomains).toEqual(['github']);
    expect(policy.unexpectedDomains).toEqual(['slack']);
    expect(policy.violations).toEqual(['missing_selected_domains:github', 'unexpected_domains:slack']);
  });

  it('reports a plan whose tools never ran', () => {
    expect(checkToolPolicy(['github'], []).violations).toContain('required_tool_call_missing');
  });
});
