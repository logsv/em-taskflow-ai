import { z } from 'zod';
import { sbiAgentPromptTemplate } from './prompts.js';
import { createDeterministicToolHarness } from '../mcp/baseToolHarness.js';
import databaseService from '../db/postgres.js';
import settingsService from '../services/settingsService.js';
import identityService from '../services/identityService.js';
import { warn } from '../utils/logger.js';
import { createMicroAgent, safeExecuteMCPTool, resolveMemberTarget, whichEngineerQuestion } from './baseAgent.js';
import { swallow, recordHandledError } from '../core/safe.js';

// Subjective labels are not observations. They are taken out and the manager is asked to
// describe what they saw instead: the tool never invents the behaviour behind a label.
const SUBJECTIVE_LABELS = /\b(lazy|unmotivated|slacking|careless|reckless|sloppy|abrasive|aggressive|rude|arrogant|stubborn|rockstar|10x|ninja|slow|lagging behind)\b/gi;

function sanitizeSubjectiveDraft(rawText) {
  if (!rawText) return { text: '', eliminatedTerms: [] };
  const eliminatedTerms = [];
  const text = rawText
    .replace(SUBJECTIVE_LABELS, (matched) => {
      eliminatedTerms.push(matched.toLowerCase());
      return "[label removed: describe what you observed]";
    })
    .trim();
  return { text, eliminatedTerms: Array.from(new Set(eliminatedTerms)) };
}

const IMPACT_SPLIT = /,?\s*(?:which|and (?:this|that|it))?\s*\b(caused|causing|resulted in|resulting in|led to|leading to|delayed|delaying|blocked|blocking|meant|cut|reduced|improved|saved|unblocked)\b\s*/i;
const SITUATION_LEAD = /^\s*((?:during|in|at|on|while)\s[^,.]{3,80}),\s*/i;
const REQUEST_PREFIX = /^(?:please\s+)?(?:draft|generate|format|write|provide|create|prepare)\s+(?:an?\s+)?(?:sbi\s+)?(?:coaching\s+)?(?:feedback|note|notes)?\s*(?:(?:for|on|regarding|about|to)\s+[^:]{1,60}?:\s*|(?:for|on|regarding|about|to)\s+)/i;

const REQUEST_CLAUSE = /\b(?:and\s+)?(?:please\s+)?(?:draft|generate|format|write|provide|create|prepare)\s+(?:(?:an?|some|the)\s+)?(?:(?:sbi|coaching|constructive)\s+)*(?:feedback|note|notes)\b/i;
const OTHER_REQUEST = /^\s*(?:please\s+)?(?:evaluate|calculate|check|review|show|list|analy[sz]e|assess|summari[sz]e|audit|compare|give|tell|what|how|which|run)\b/i;
const ROLE_ONLY = /^(?:(?:for|to|about|on)\s+)?(?:the|our|my|a|an)\s+(?:[\w-]+\s+){0,3}(?:lead|engineer|developer|dev|manager|architect|designer|tester|intern)[.!?\s]*$/i;

/**
 * The manager's observations without the request around them. "Check the PRs and draft SBI feedback
 * for the on-call lead" holds no observation, so it gives ''.
 */
function notesOnly(rawText, engineerNames = []) {
  const text = String(rawText || '').trim();
  const request = text.match(REQUEST_CLAUSE);
  if (!request) return text;
  const before = text.slice(0, request.index).trim();
  const after = text.slice(request.index);
  const about = after.slice(request[0].length).trim();
  const bare = about.replace(/^(?:for|to|about|on)\s+/i, '').replace(/[@.!?\s]+$/g, '').replace(/^@/, '').toLowerCase();
  const namesOnlyThePerson = !about || ROLE_ONLY.test(about) || engineerNames.some((n) => n && n.toLowerCase() === bare);
  const notes = [OTHER_REQUEST.test(before) ? '' : before, namesOnlyThePerson ? '' : after];
  return notes.filter(Boolean).join(' ').trim();
}

// Something that happened: "missed the release", "was late", "struggling with reviews". Words that only
// describe the request ("detailed feedback", "structured note") are not.
const OBSERVED_RE = /\b(?!(?:detailed|structured|balanced|focused|based|needed|related|recommended|named|evidenced|grounded|tailored)\b)(?:[a-z]{3,}ed|was|were|did|didn't|kept|broke|took|left|made|wrote|led|gave|went|ran|struggling|failing|ignoring|skipping|missing|interrupting)\b/i;

/** True when a request already says what someone did. That belongs to one person, never to a whole team. */
export function holdsObservation(text) {
  return OBSERVED_RE.test(String(text || ''));
}

/** The roster member the feedback is about, or null. A name that was given is never swapped for another. */
async function feedbackMember(inputArgs = {}) {
  if (inputArgs.engineer_id) return (await resolveMemberTarget(inputArgs.engineer_id)).member;
  return identityService.resolveMemberFromText(inputArgs.raw_draft || '');
}

/** Items of a live search, or null when the call failed. An empty list is an answer: nothing matched. */
function itemsOf(res, key) {
  if (Array.isArray(res)) return res;
  return res && res.status !== 'UNAVAILABLE' && Array.isArray(res[key]) ? res[key] : null;
}

/** Split manager notes into situation / behaviour / impact, using only the words in the notes. */
export function splitSbiNotes(rawText = '', engineerName = null) {
  let text = String(rawText || '').replace(REQUEST_PREFIX, '').trim();
  let situation = null;
  const lead = text.match(SITUATION_LEAD);
  if (lead) {
    situation = lead[1].trim();
    text = text.slice(lead[0].length);
  }
  let behavior = text;
  let impact = null;
  const split = text.match(IMPACT_SPLIT);
  if (split && split.index > 0) {
    behavior = text.slice(0, split.index);
    const verb = split[1].toLowerCase();
    const rest = text.slice(split.index + split[0].length);
    impact = /^(caused|causing|resulted in|resulting in|led to|leading to|meant)$/.test(verb) ? rest : `${verb.replace(/ing$/, 'ed')} ${rest}`;
  }
  const tidy = (t) => (t ? t.trim().replace(/[.\s]+$/, '') : null) || null;
  // Notes are written about the engineer; the feedback speaks to them.
  const first = String(engineerName || '').trim().split(/\s+/)[0];
  const subject = first && /^[a-z][a-z'-]+$/i.test(first) ? `(?:[Hh]e|[Ss]he|[Tt]hey|${first}(?:\\s+[A-Z][a-z]+)?)` : '(?:[Hh]e|[Ss]he|[Tt]hey)';
  behavior = behavior
    .replace(new RegExp(`^${subject}\\s+(?:was|were)\\b`), 'you were')
    .replace(new RegExp(`^${subject}\\s+`), 'you ');
  return { situation: tidy(situation), behavior: tidy(behavior), impact: tidy(impact) };
}

const MISSING = {
  situation: '_Not in your notes: say when and where this happened._',
  behavior: '_Not in your notes: describe what the engineer did that you observed._',
  impact: '_Not in your notes: describe the effect on the team, the customer or the delivery._',
  action_plan: '_Not agreed yet: settle the next step together in the 1-on-1._',
};

function linkifyWorkItems(text, repo) {
  if (!text || typeof text !== 'string') return text;
  const cached = settingsService.getCachedSettings();
  const defaultRepo = cached?.mcp?.github?.owner && cached?.mcp?.github?.repo 
    ? `${cached.mcp.github.owner}/${cached.mcp.github.repo}` 
    : (cached?.mcp?.github?.repo || null);
  const targetRepo = repo && repo !== 'github_repo' ? repo : defaultRepo;
  const jiraUrl = (cached?.mcp?.jira?.url || null)?.replace(/\/$/, '');

  // Linkify PR #123 or #123 (avoiding already formatted markdown links)
  let out = text.replace(/(?<!\[)\b(PR\s+#?|#)(\d+)\b(?!\])/gi, (_match, _prefix, num) => {
    return targetRepo ? `[PR #${num}](https://github.com/${targetRepo}/pull/${num})` : `\`PR #${num}\``;
  });
  // Linkify Jira issue keys like ENG-104
  out = out.replace(/(?<!\[)\b([A-Z]{2,6}-\d+)\b(?!\])/g, (_match, key) => {
    return jiraUrl ? `[${key}](${jiraUrl}/browse/${key})` : `\`${key}\``;
  });
  return out;
}

function smartLowerFirst(text) {
  if (!text || typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (/^(PR|CI|CD|API|SQL|AWS|SLA|SBI|NVC|OAuth|DB|REST|MCP|HTTP|JSON|DORA)\b/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed.charAt(0).toLowerCase() + trimmed.slice(1);
}

export const sbiFeedbackTool = createDeterministicToolHarness({
  name: 'format_sbi_feedback',
  description: 'Formats performance feedback using the Situation-Behavior-Impact (SBI) framework, scrubs subjective bias, links GitHub/Jira artifacts, generates 1-on-1 talking scripts, and persists records.',
  featureFlagKey: 'sbi',
  schema: z.object({
    sources: z.array(z.string()).default(['default', 'github', 'jira', 'notion', 'slack']),
    mode: z.enum(['ANALYZE', 'LIST_RAW', 'DRILL_DOWN', 'CONCEPTUAL_ONLY']).default('ANALYZE'),
    target: z.enum(['ALL', 'TALKING_SCRIPT', 'BIAS_AUDIT', 'ACTION_PLAN', 'RECORDS']).default('ALL'),
    engineer_id: z.string().optional().describe('Recipient name, alias, or engineer ID, as on the team roster'),
    raw_draft: z.string().optional().describe('Raw unstructured manager notes or observations'),
    feedback_type: z.enum(['CONSTRUCTIVE_COACHING', 'POSITIVE_PRAISE', 'PERFORMANCE_REVIEW', 'INCIDENT_POSTMORTEM']).default('CONSTRUCTIVE_COACHING'),
    situation: z.string().optional().describe('Specific event or context where the behavior occurred'),
    behavior: z.string().optional().describe('Observable actions or behaviors exhibited'),
    impact: z.string().optional().describe('Impact or result of the behavior on team/project'),
    action_plan: z.string().optional().describe('Actionable growth steps or next actions'),
    context_type: z.string().default('1on1_meeting'),
    recipient_role: z.string().default('Software Engineer'),
    fetch_fresh_data: z.boolean().default(true),
  }),
  // Tier 1: Model Context Protocol (MCP) & Live Multi-Source Executors
  mcpExecutors: {
    slack: async (inputArgs) => {
      try {
        const member = await feedbackMember(inputArgs);
        if (!member) return null;
        const messages = itemsOf(await safeExecuteMCPTool('slack_search_messages', { query: member.displayName }), 'messages');

        if (messages) {
          return {
            discussion_threads_count: messages.length,
            recent_messages: messages.slice(0, 3).map((m) => ({
              user: m.user,
              text: m.text,
              ts: m.ts,
            })),
            source: 'mcp_slack',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'sbiHarness', action: 'slackExecutor', err: err.message }, 'Slack executor notice');
      }
      return null;
    },
    github: async (inputArgs) => {
      try {
        const member = await feedbackMember(inputArgs);
        if (!member?.githubUsername) return null;
        const prs = itemsOf(await safeExecuteMCPTool('search_issues', { query: `is:pr author:${member.githubUsername}` }), 'items');

        if (prs) {
          const cached = settingsService.getCachedSettings();
          const defaultRepo = cached?.mcp?.github?.owner && cached?.mcp?.github?.repo 
            ? `${cached.mcp.github.owner}/${cached.mcp.github.repo}` 
            : (cached?.mcp?.github?.repo || 'github_repo');
          return {
            related_prs_count: prs.length,
            recent_prs: prs.slice(0, 3).map((p) => ({
              number: p.number ?? null,
              title: p.title || '(untitled PR)',
              html_url: p.html_url || (p.number ? `https://github.com/${defaultRepo}/pull/${p.number}` : null),
            })),
            source: 'mcp_github',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'sbiHarness', action: 'githubExecutor', err: err.message }, 'GitHub executor notice');
      }
      return null;
    },
    jira: async (inputArgs) => {
      try {
        const member = await feedbackMember(inputArgs);
        const { toolUsername } = member ? await resolveMemberTarget(member.id, 'jira') : {};
        if (!toolUsername) return null;
        const jql = `assignee = "${toolUsername}" AND (status in (Blocked, Closed, Done) OR issuetype in (Bug, Incident))`;
        const issues = itemsOf(await safeExecuteMCPTool('jira_search', { jql }), 'issues');

        if (issues) {
          return {
            related_tickets_count: issues.length,
            recent_tickets: issues.filter((iss) => iss?.key).slice(0, 3).map((iss) => ({
              key: iss.key,
              summary: iss.summary || iss.fields?.summary || '(no summary)',
            })),
            source: 'mcp_jira',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'sbiHarness', action: 'jiraExecutor', err: err.message }, 'Jira executor notice');
      }
      return null;
    },
    notion: async (inputArgs) => {
      try {
        const member = await feedbackMember(inputArgs);
        if (!member) return null;
        const pages = itemsOf(await safeExecuteMCPTool('notion_search', { query: `1-on-1 feedback ${member.displayName}` }), 'results');

        if (pages) {
          return {
            feedback_notes_count: pages.length,
            past_notes: pages.filter((p) => p?.url).slice(0, 2).map((p) => ({
              title: p.title || p.name || 'Untitled page',
              url: p.url,
            })),
            source: 'mcp_notion',
            synced_at: new Date().toISOString(),
          };
        }
      } catch (err) {
        warn({ module: 'sbiHarness', action: 'notionExecutor', err: err.message }, 'Notion executor notice');
      }
      return null;
    },
    default: async (inputArgs) => {
      const member = await feedbackMember(inputArgs);
      if (!member) return null; // computeMath asks who is meant; nothing is saved
      const names = [member.displayName, member.displayName?.split(' ')[0], member.githubUsername, inputArgs.engineer_id, ...(member.aliases || [])];
      const { text: cleanedDraft, eliminatedTerms } = sanitizeSubjectiveDraft(notesOnly(inputArgs.raw_draft, names));
      const fromNotes = splitSbiNotes(cleanedDraft, member.displayName);
      const explicit = (v) => (v ? sanitizeSubjectiveDraft(v).text : null);

      // Explicit fields win; otherwise only what the manager's notes say. Nothing is invented.
      const situationText = explicit(inputArgs.situation) || fromNotes.situation;
      const behaviorText = explicit(inputArgs.behavior) || fromNotes.behavior;
      const impactText = explicit(inputArgs.impact) || fromNotes.impact;
      const actionPlanText = explicit(inputArgs.action_plan) || null;
      for (const field of [inputArgs.situation, inputArgs.behavior, inputArgs.impact]) {
        eliminatedTerms.push(...sanitizeSubjectiveDraft(field || '').eliminatedTerms);
      }

      // A request without any observation is not a feedback record.
      if (situationText || behaviorText || impactText) {
        await databaseService.saveSbiRecord({
          engineer_id: member.id,
          situation: situationText,
          behavior: behaviorText,
          impact: impactText,
          action_plan: actionPlanText,
        }).catch(swallow('agent.sbiAgent.saveSbiRecord'));
      }

      const effectiveRole = member.currentLevel ? member.currentLevel.replace(/_/g, ' ') : inputArgs.recipient_role;

      return {
        engineer_id: member.id,
        recipient_name: member.displayName,
        recipient_role: effectiveRole,
        context_type: inputArgs.context_type,
        feedback_type: inputArgs.feedback_type,
        situation: situationText,
        behavior: behaviorText,
        impact: impactText,
        action_plan: actionPlanText,
        eliminated_terms: eliminatedTerms,
        data_source: 'manager_notes',
        synced_at: new Date().toISOString(),
      };
    },
  },
  // Saved feedback stands in for the notes only. A live source that failed is reported as unavailable.
  dbCacheFallback: async (source, inputArgs = {}) => {
    if (['github', 'jira', 'notion', 'slack'].includes(source)) {
      return { is_cached: true, data_source: 'none', data_availability: 'live_data_unavailable' };
    }
    const member = await feedbackMember(inputArgs).catch(swallow('agent.sbiAgent.dbCacheFallback.member', null));
    if (!member) {
      return { engineer_id: null, situation: null, behavior: null, impact: null, action_plan: null, is_cached: true, data_source: 'none', data_availability: inputArgs?.engineer_id ? 'engineer_not_in_roster' : 'engineer_not_specified' };
    }
    try {
      const records = await databaseService.getSbiRecords(member.id).catch(swallow('agent.sbiAgent.dbCacheFallback', []));
      if (records && records.length > 0) {
        return {
          ...records[0],
          is_cached: true,
          recipient_name: member.displayName,
          data_source: 'postgres_sbi_records',
          synced_at: records[0].created_at ? new Date(records[0].created_at).toISOString() : null,
        };
      }
      return {
        engineer_id: member.id,
        recipient_name: member.displayName,
        situation: null,
        behavior: null,
        impact: null,
        action_plan: null,
        is_cached: true,
        data_source: 'postgres_sbi_records',
        data_availability: 'no_sbi_records',
      };
    } catch (err) {
      recordHandledError('agent.sbiAgent.dbCacheFallback', err);
      return { engineer_id: inputArgs?.engineer_id || null, situation: null, behavior: null, impact: null, action_plan: null, is_cached: true, data_source: 'none', data_availability: 'error' };
    }
  },
  computeMath: async (sourceResults, inputArgs) => {
    const data = sourceResults.default?.data || {};
    const mode = inputArgs.mode || 'ANALYZE';
    const member = await feedbackMember(inputArgs);
    if (!member) {
      return {
        mode,
        status: 'NEEDS_ENGINEER',
        data_availability: inputArgs.engineer_id ? 'engineer_not_in_roster' : 'engineer_not_specified',
        summary: `### 🎯 SBI Feedback\n\n> ${await whichEngineerQuestion(inputArgs.engineer_id)}`,
      };
    }
    const engineerId = member.displayName; // how the person is named in the text
    const role = data.recipient_role || inputArgs.recipient_role || 'Software Engineer';
    const feedbackType = inputArgs.feedback_type || 'CONSTRUCTIVE_COACHING';

    if (mode === 'LIST_RAW') {
      const historyRecords = await databaseService.getSbiRecords(member.id).catch(swallow('agent.sbiAgent.computeMath', []));
      const recordRows = historyRecords.map((r) => {
        return `| \`${r.created_at ? new Date(r.created_at).toLocaleDateString() : 'Recent'}\` | **${r.feedback_type || 'COACHING'}** | *${(r.situation || '').slice(0, 45)}...* | 🟢 Recorded |`;
      });
      const listSummary = `### 📋 SBI Feedback History: ${engineerId} (${historyRecords.length} Records)\n\n` +
        `| Date | Type | Situation Context | Status |\n| :--- | :--- | :--- | :---: |\n` +
        (recordRows.length > 0 ? recordRows.join('\n') : '| *No previous SBI coaching records logged* | - | - | 🟢 Clean Record |') +
        `\n\n> 💡 **SBI Best Practice**: Maintain a bi-weekly cadence of constructive and reinforcing feedback.`;

      return {
        mode: 'LIST_RAW',
        target: inputArgs.target || 'ALL',
        engineer_id: member.id,
        displayName: member.displayName,
        totalRecords: historyRecords.length,
        items: historyRecords,
        summary: listSummary,
      };
    }

    const situation = data.situation || null;
    const behavior = data.behavior || null;
    const impact = data.impact || null;
    const actionPlan = data.action_plan || null;
    const eliminatedTerms = Array.from(new Set(data.eliminated_terms || []));
    const missingParts = ['situation', 'behavior', 'impact'].filter((k) => !{ situation, behavior, impact }[k]);
    const show = (value, key) => (value ? `*${linkifyWorkItems(value)}*` : MISSING[key]);

    const linkedSituation = show(situation, 'situation');
    const linkedBehavior = show(behavior, 'behavior');
    const linkedImpact = show(impact, 'impact');
    const linkedActionPlan = show(actionPlan, 'action_plan');

    // The script only repeats what the notes say; it is not written until the behaviour is known.
    const when = situation ? ` ${/^(during|in|at|on|while|when)\b/i.test(situation) ? smartLowerFirst(situation) : `during ${smartLowerFirst(situation)}`}` : '';
    const effect = !impact ? '' : /^(delayed|blocked|cut|reduced|improved|saved|unblocked)\b/i.test(impact) ? `, which ${smartLowerFirst(impact)}` : `, that led to ${smartLowerFirst(impact)}`;
    const speakable = (t) => String(t || '').replace(/^you\s+/i, '');
    const next = actionPlan ? ` Let's agree that you ${smartLowerFirst(actionPlan)}.` : '';
    let talkingScript = null;
    if (behavior && eliminatedTerms.length === 0) {
      talkingScript = feedbackType === 'POSITIVE_PRAISE'
        ? `"${engineerId}, I want to highlight something${when}: when you ${smartLowerFirst(speakable(behavior))}${effect}. Thank you for setting that standard for the team.${next}"`
        : `"${engineerId}, I want to talk about something${when}. When you ${smartLowerFirst(speakable(behavior))}${effect}. I'd like to hear how you saw it.${next} How can I support you with this?"`;
    }

    const ghData = sourceResults.github?.data || {};
    const jiraData = sourceResults.jira?.data || {};
    const notionData = sourceResults.notion?.data || {};
    const slackData = sourceResults.slack?.data || {};

    const jiraSite = settingsService.getCachedSettings()?.mcp?.jira?.url?.replace(/\/$/, '') || null;
    const artifactLines = [];
    if (ghData.recent_prs && ghData.recent_prs.length > 0) {
      artifactLines.push(`- **GitHub PR Evidence**: ${ghData.recent_prs.map((p) => `[PR #${p.number}](${p.html_url}) (${p.title})`).join(', ')}`);
    }
    if (jiraData.recent_tickets && jiraData.recent_tickets.length > 0) {
      artifactLines.push(`- **Jira Tickets & Incidents**: ${jiraData.recent_tickets.map((t) => (jiraSite ? `[${t.key}](${jiraSite}/browse/${t.key})` : `\`${t.key}\``) + (t.summary ? ` (${t.summary})` : '')).join(', ')}`);
    }
    if (notionData.past_notes && notionData.past_notes.length > 0) {
      artifactLines.push(`- **Notion 1-on-1 History**: ${notionData.past_notes.map((n) => `[${n.title}](${n.url})`).join(', ')}`);
    }
    if (slackData.recent_messages && slackData.recent_messages.length > 0) {
      artifactLines.push(`- **Slack Communications**: ${slackData.recent_messages.map((m) => `"${(m.text || '').slice(0, 50)}..."`).join(', ')}`);
    }
    const artifactsSection = artifactLines.length > 0
      ? `\n\n### 🔗 Corroborating Workspace Artifacts\n${artifactLines.join('\n')}`
      : '';

    const scriptText = talkingScript || (behavior
      ? '_No script yet: replace the subjective labels above with what you observed, then ask again._'
      : '_No script yet: add the behaviour you observed and I will draft one from your words._');
    const labelLines = eliminatedTerms.length > 0
      ? `- **Subjective labels taken out**: ${eliminatedTerms.map((t) => `"${t}"`).join(', ')}. Replace each with what you saw the engineer do.`
      : '- **Subjective labels**: none found in your notes.';
    const gapsLine = missingParts.length > 0
      ? `- **Missing from your notes**: ${missingParts.join(', ')}. Add these before the conversation; nothing was filled in for you.`
      : '- **Situation, behaviour and impact**: all taken from your notes.';
    const biasRisk = eliminatedTerms.length > 0 ? 'LABELS_REMOVED' : 'NONE_FOUND';

    if (mode === 'DRILL_DOWN') {
      let drillSummary = '';
      if (inputArgs.target === 'TALKING_SCRIPT') {
        drillSummary = `### 🎙️ 1-on-1 Talking Script: ${engineerId}\n\n> ${scriptText}\n\n` +
          `- **Delivery Guidance**: Keep a blameless, curious posture and give ${engineerId} time to respond.\n` +
          '- **Follow-up**: Log what you both agreed in the 1-on-1 notes.';
      } else if (inputArgs.target === 'BIAS_AUDIT') {
        drillSummary = `### 🛡️ Bias Check: ${engineerId}\n\n${labelLines}\n${gapsLine}`;
      } else {
        drillSummary = `### 🎯 SBI Coaching Deep Dive: ${engineerId}\n\n` +
          `- **📍 Situation**: ${linkedSituation}\n- **👀 Behavior**: ${linkedBehavior}\n- **💥 Impact**: ${linkedImpact}\n- **🌱 Next step**: ${linkedActionPlan}\n\n` +
          `> **1-on-1 Script**: ${scriptText}`;
      }
      return {
        mode: 'DRILL_DOWN', target: inputArgs.target || 'ALL', engineer_id: member.id,
        displayName: member.displayName, feedback_type: feedbackType,
        situation, behavior, impact, action_plan: actionPlan, missing_parts: missingParts, summary: drillSummary,
      };
    }

    const summaryText = `### 🎯 Situation-Behavior-Impact (SBI) Feedback: ${engineerId} (${role})

> **Context**: ${inputArgs.context_type || '1on1_meeting'} | **Type**: ${feedbackType} | **Source**: your notes${missingParts.length > 0 ? ` (missing: ${missingParts.join(', ')})` : ''}

| Dimension | From your notes |
| :--- | :--- |
| **📍 Situation** | ${linkedSituation} |
| **👀 Behavior** | ${linkedBehavior} |
| **💥 Impact** | ${linkedImpact} |
| **🌱 Next step** | ${linkedActionPlan} |

<details>
<summary><b>🛡️ Bias Check</b></summary>

${labelLines}
${gapsLine}${artifactsSection}

</details>

<details>
<summary><b>💬 1-on-1 Talking Script</b></summary>

> ${scriptText}

- **Follow-up**: Agree the next step together and review it at your next 1-on-1.

</details>
`;

    return {
      mode: 'ANALYZE',
      framework: 'Situation-Behavior-Impact (SBI)',
      engineer_id: member.id,
      displayName: member.displayName,
      recipient_role: role,
      context_type: inputArgs.context_type || '1on1_meeting',
      feedback_type: feedbackType,
      structured_feedback: {
        situation,
        behavior,
        impact,
        action_plan: actionPlan,
      },
      objectivity_audit: {
        tone_objectivity_score: null,
        bias_risk: biasRisk,
        eliminated_terms: eliminatedTerms,
      },
      talking_script: talkingScript,
      missing_parts: missingParts,
      // null: the source was not read. An empty list: it was, and had nothing.
      artifacts: {
        pull_requests: ghData.recent_prs?.map((p) => ({ label: `PR #${p.number}: ${p.title}`, url: p.html_url })) ?? null,
        tickets: jiraData.recent_tickets?.map((t) => ({ label: `${t.key}: ${t.summary}`, url: jiraSite ? `${jiraSite}/browse/${t.key}` : null })) ?? null,
        notes: notionData.past_notes?.map((n) => ({ label: n.title, url: n.url })) ?? null,
      },
      summary: summaryText,
    };
  },
});

export function createSbiAgent(customTools = null, options = {}) {
  return createMicroAgent({
    name: 'sbi_agent',
    defaultTool: sbiFeedbackTool,
    promptTemplate: sbiAgentPromptTemplate,
    customTools,
    options,
  });
}
