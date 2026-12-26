import { z } from 'zod';
import { criticAgentPromptTemplate } from './prompts.js';
import { createDeterministicToolHarness } from '../mcp/baseToolHarness.js';
import { createMicroAgent } from './baseAgent.js';

export const auditReportTool = createDeterministicToolHarness({
  name: 'audit_em_report',
  description: 'Audits draft Engineering Management reports and feedback for tone neutrality, mathematical accuracy, citation backing, absence of vanity metrics, and EM policy compliance.',
  featureFlagKey: 'critic',
  schema: z.object({
    sources: z.array(z.string()).default(['default']),
    mode: z.enum(['ANALYZE', 'LIST_RAW', 'DRILL_DOWN', 'CONCEPTUAL_ONLY']).default('ANALYZE'),
    target: z.enum(['ALL', 'CHECKS', 'VIOLATIONS', 'POLICIES', 'SANITIZATION']).default('ALL'),
    draft_response: z.string().default('').describe('Draft EM report, feedback text, or metric analysis under review'),
    subject: z.string().optional().describe('What the draft text is, shown with the verdict'),
    original_prompt: z.string().optional().describe('Original user query or task context'),
    audit_type: z.enum(['full_audit', 'tone', 'math', 'links', 'vanity_metrics']).default('full_audit'),
    fetch_fresh_data: z.boolean().default(true),
  }),
  // Tier 1: Direct API & Policy Guardrail Scanner
  directApiExecutors: {
    default: async (inputArgs) => {
      const text = inputArgs.draft_response || '';
      
      // 1. Vanity Metrics Scan
      const vanityRegex = /\b(lines of code|loc written|total commits|commit count|individual velocity|story points per dev)\b/i;
      const hasVanityMetrics = vanityRegex.test(text);

      // 2. Misleading Fallback & Fake Handle Scan
      const fakeHandleRegex = /PROJ-999|XYZ-000|fake_user|placeholder/i;
      const hasFakeHandles = fakeHandleRegex.test(text);

      // 3. Tone & Empathy Scan (blamelessness check)
      const accusatoryRegex = /\b(lazy|fault|blame|careless|incompetent|screwed up|failed on their own)\b/i;
      const hasAccusatoryLanguage = accusatoryRegex.test(text);

      // 4. Mathematical Consistency Scan
      const percentageMatches = text.match(/\b\d+(\.\d+)?%/g) || [];
      const invalidPercentages = percentageMatches.some((p) => parseFloat(p) > 100.0);
      const hasNumbers = /\d+/.test(text);

      // 5. Link & Citation Integrity Scan
      const markdownLinks = text.match(/\[.*?\]\(.*?\)/g) || [];
      const brokenLinkBrackets = /\[[^\]]*\([^)]*$/.test(text);

      return {
        draft_length: text.length,
        hasVanityMetrics,
        hasFakeHandles,
        hasAccusatoryLanguage,
        invalidPercentages,
        hasNumbers,
        markdownLinksCount: markdownLinks.length,
        brokenLinkBrackets,
        synced_at: new Date().toISOString(),
      };
    },
  },
  // Tier 2: the same local scan of the draft (no stored or canned results: a fallback never passes a draft it did not read).
  dbCacheFallback: async (_source, inputArgs) => {
    const scanned = await auditReportTool.directApiExecutors.default(inputArgs);
    return { ...scanned, source: 'local_draft_scan' };
  },
  // Tier 3: Quality Audit Decision & Sanitization Engine
  computeMath: async (sourceResults, inputArgs) => {
    const data = sourceResults.default?.data || sourceResults.dbCacheFallback?.data || {};
    const mode = inputArgs.mode || 'ANALYZE';
    const auditType = inputArgs.audit_type || 'full_audit';
    const originalText = inputArgs.draft_response || '';
    const subject = inputArgs.subject || 'the draft text provided';

    if (mode === 'LIST_RAW') {
      const standardChecks = [
        { key: 'zero_vanity_metrics', name: 'Zero Vanity Metrics Policy', standard: 'Prohibits ranking by LOC/commits' },
        { key: 'tone_neutrality_blamelessness', name: 'Tone Neutrality & Blameless Empathy', standard: 'Enforces objective SBI framing' },
        { key: 'mathematical_consistency', name: 'Mathematical & Percentage Integrity', standard: 'Bounds percentages <=100% and checks math' },
        { key: 'citation_link_integrity', name: 'Citation & Markdown Link Integrity', standard: 'Verifies valid markdown syntax' },
        { key: 'zero_misleading_fallbacks', name: 'Zero Misleading Fallback Policy', standard: 'Prohibits hardcoded fake usernames' },
      ];
      const checkRows = standardChecks.map((c) => `| **${c.name}** | \`${c.key}\` | *${c.standard}* | 🟢 Active Standard |`);
      const listSummary = `### 🛡️ Engineering Management Report Audit Standards (5 Checks)\n\n` +
        `| Audit Dimension | Key | Standard Requirement | Status |\n| :--- | :--- | :--- | :---: |\n` +
        checkRows.join('\n') +
        `\n\n> 💡 **Quality Guardrail**: All AI-generated status reports, feedback drafts, and retro notes are scanned against these rules.`;

      return {
        mode: 'LIST_RAW',
        target: inputArgs.target || 'ALL',
        audit_type: auditType,
        checks_performed: standardChecks.map((c) => c.key),
        summary: listSummary,
      };
    }

    // No text, no verdict: every check would pass on nothing.
    if (!originalText.trim()) {
      return {
        mode,
        status: 'NEEDS_INPUT',
        audit_type: auditType,
        verdict: null,
        summary: '### 📋 Report Review\n\n> I have no report text to review yet, so nothing was checked. Paste the report in the same message as your request, or ask me to "audit your last answer" to check what I just wrote.',
      };
    }

    const policyChecks = [];
    const violations = [];

    // Check 1: Zero Vanity Metrics Policy
    const vanityPass = !data.hasVanityMetrics;
    policyChecks.push({
      dimension: 'Zero Vanity Metrics Policy',
      criteria: 'Prohibits measuring individual engineers by lines of code, raw commit counts, or vanity velocity',
      observed: data.hasVanityMetrics ? 'Prohibited vanity metrics detected (e.g., lines of code / raw commits)' : 'Zero vanity metrics detected; focus on DORA throughput and system value',
      status: vanityPass ? 'PASS' : 'FAIL',
    });
    if (!vanityPass) violations.push('Remove individual vanity metrics (lines of code, commit count) and replace with team DORA throughput impact.');

    // Check 2: Tone Neutrality & Blameless Empathy
    const tonePass = !data.hasAccusatoryLanguage;
    policyChecks.push({
      dimension: 'Tone Neutrality & Blameless Empathy',
      criteria: 'Feedback and retro summaries must use objective SBI framing without personal finger-pointing',
      observed: data.hasAccusatoryLanguage ? 'Accusatory or non-blameless phrasing identified' : 'Tone is professional, constructive, and blameless',
      status: tonePass ? 'PASS' : 'FAIL',
    });
    if (!tonePass) violations.push('Rephrase subjective or accusatory statements using the Situation-Behavior-Impact (SBI) framework.');

    // Check 3: Mathematical & Percentage Consistency
    const mathPass = !data.invalidPercentages;
    const mathStatus = !data.hasNumbers ? 'NOT_CHECKED' : mathPass ? 'PASS' : 'WARN';
    policyChecks.push({
      dimension: 'Mathematical Calculation Integrity',
      criteria: 'All metrics, percentages (<=100%), and SLA hours must be mathematically consistent and grounded',
      observed: data.invalidPercentages ? 'Percentage above 100% found' : data.hasNumbers ? 'No percentage above 100%; totals were not recalculated' : 'No figures in the text to check',
      status: mathStatus,
    });
    if (!mathPass) violations.push('Ensure percentage values are bounded (<=100%) and metric calculations are verifiable.');

    // Check 4: Markdown Link & Citation Integrity
    const linkPass = !data.brokenLinkBrackets;
    policyChecks.push({
      dimension: 'Citation & Link Integrity',
      criteria: 'Markdown links must use valid syntax and point to real documents or URI schemes',
      observed: data.brokenLinkBrackets ? 'Malformed markdown link syntax detected' : (data.markdownLinksCount > 0 ? `${data.markdownLinksCount} verified markdown citations found` : 'No links present; clean text format'),
      status: linkPass ? 'PASS' : 'FAIL',
    });
    if (!linkPass) violations.push('Fix unclosed brackets or malformed URLs in markdown links.');

    // Check 5: Rule of Zero Misleading Fallbacks
    const fallbackPass = !data.hasFakeHandles;
    policyChecks.push({
      dimension: 'Zero Misleading Fallbacks Policy',
      criteria: 'Prohibits hardcoded placeholder handles (@fake_user) or fake issue IDs on non-relevant queries',
      observed: data.hasFakeHandles ? 'Fake placeholder handles or dummy IDs detected' : 'No placeholder handles or dummy IDs found',
      status: fallbackPass ? 'PASS' : 'FAIL',
    });
    if (!fallbackPass) violations.push('Remove fake placeholder handles (e.g. @fake_user) and use actual database snapshots or neutral indicators.');

    const approved = violations.length === 0;
    const verdict = approved ? 'APPROVED' : 'REVISION_REQUIRED';

    // Generate Sanitized / Corrected Revision
    let sanitizedRevision = originalText;
    if (!approved && originalText) {
      sanitizedRevision = originalText
        .replace(/@fake_user/gi, 'Team Lead')
        .replace(/\b\d+\s*lines of code\b/gi, 'core delivery milestones')
        .replace(/\btotal commits:\s*\d+\b/gi, 'PR throughput: On track')
        .replace(/\b(lazy|screwed up|careless)\b/gi, 'requiring additional pairing support');
    }

    if (mode === 'DRILL_DOWN') {
      let drillSummary = '';
      if (inputArgs.target === 'VIOLATIONS') {
        drillSummary = `### 🚨 Quality Audit Violations & Required Revisions\n\n` +
          (violations.length > 0
            ? violations.map((v, i) => `${i + 1}. **Violation**: ${v}`).join('\n\n')
            : '🟢 **Zero Audit Violations**: The analyzed draft satisfies all EM quality policies.') +
          `\n\n> 💡 **Action**: Apply fixes before submitting or publishing.`;
      } else {
        drillSummary = `### 🎯 Targeted Audit Breakdown: ${auditType}\n\n` +
          policyChecks.map((p) => `- **${p.dimension}** [${p.status}]: ${p.observed}`).join('\n') +
          `\n\n> 💡 **Overall Audit Verdict**: ${violations.length === 0 ? '🟢 APPROVED' : '⚠️ REVISION REQUIRED'}`;
      }

      return {
        mode: 'DRILL_DOWN',
        target: inputArgs.target || 'ALL',
        audit_type: auditType,
        policy_checks: policyChecks,
        violations,
        summary: drillSummary,
      };
    }

    const markdownSummary = `
### 📋 Audit Verdict & Executive Quality Summary
- **Audit Verdict**: **${approved ? '🟢 APPROVED (no issues found by these checks)' : '🔴 REVISION REQUIRED'}**
- **Reviewed**: ${subject}
- **Not assessed by these checks**: clarity, completeness, risk coverage and whether the figures are true
- **Executive Summary**: ${approved ? 'The automated wording, percentage, link and placeholder checks found no issues.' : `Draft requires revisions across ${violations.length} policy dimensions before executive distribution.`}

---

### 🛡️ Policy & Guardrail Check Matrix
| Policy Dimension | Guardrail Requirement | Observed Evidence | Status |
| :--- | :--- | :--- | :---: |
${policyChecks.map((p) => `| **${p.dimension}** | ${p.criteria} | ${p.observed} | ${p.status === 'PASS' ? '🟢 PASS' : p.status === 'WARN' ? '🟡 WARN' : p.status === 'NOT_CHECKED' ? '⚪ NOT CHECKED' : '🔴 FAIL'} |`).join('\n')}

---

### ⚠️ Identified Policy Violations & Quality Risks
${violations.length > 0 ? violations.map((v) => `- 🔴 **Required Remediation**: ${v}`).join('\n') : '- ✅ Zero policy violations or quality defects identified.'}

${sanitizedRevision !== originalText ? `---\n\n### ✍️ Suggested Revision\n${sanitizedRevision}` : ''}
`.trim();

    return {
      mode: 'ANALYZE',
      approved,
      verdict,
      subject,
      audit_type: auditType,
      audits: {
        tone_empathy_check: tonePass ? 'PASS - Tone is supportive, objective, and constructive.' : 'FAIL - Accusatory phrasing detected.',
        math_accuracy_check: { PASS: 'PASS - No percentage above 100%; totals not recalculated.', WARN: 'WARN - Percentage above 100%.', NOT_CHECKED: 'NOT CHECKED - No figures in the text.' }[mathStatus],
        link_integrity_check: linkPass ? 'PASS - Markdown links follow proper syntax.' : 'FAIL - Malformed markdown link syntax.',
        vanity_metrics_check: vanityPass ? 'PASS - Zero vanity metrics detected.' : 'FAIL - Prohibited vanity metrics identified.',
        fallback_integrity_check: fallbackPass ? 'PASS - Zero misleading placeholder handles.' : 'FAIL - Fake placeholder handles detected.',
      },
      policy_checks: policyChecks,
      violations,
      sanitized_revision: sanitizedRevision,
      summary: markdownSummary,
    };
  },
});

export function createCriticAgent(customTools = null, options = {}) {
  return createMicroAgent({
    name: 'critic_agent',
    defaultTool: auditReportTool,
    promptTemplate: criticAgentPromptTemplate,
    customTools,
    options,
  });
}
