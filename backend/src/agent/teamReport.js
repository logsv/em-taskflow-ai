/**
 * Answers for the whole team when a question needs a person and names none: the domain's own tool
 * runs once per person on the roster, and the results are put in one report. Only roster records and
 * tool results are shown; a value nobody recorded or measured is written as missing.
 */
import identityService from '../services/identityService.js';
import databaseService from '../db/postgres.js';
import { warn } from '../utils/logger.js';
import { swallow } from '../core/safe.js';
import { normalizeLevel } from './peopleAgent.js';

export const MAX_TEAM_MEMBERS = 10;
const PARALLEL_MEMBERS = 4;

const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const emailsOf = (m) => [m?.email, m?.jiraEmail, m?.gcalEmail].map(norm).filter(Boolean);
const RECORDED = ['email', 'githubUsername', 'jiraAccountId', 'jiraEmail', 'gcalEmail', 'currentLevel', 'targetLevel', 'tenureMonths'];
const completeness = (m) => RECORDED.filter((k) => m[k] !== null && m[k] !== undefined && m[k] !== '').length
  + Object.keys(m.skills || {}).length;

function samePerson(a, b) {
  const same = (key) => !!norm(a[key]) && norm(a[key]) === norm(b[key]);
  return same('githubUsername') || same('jiraAccountId') || emailsOf(a).some((e) => emailsOf(b).includes(e));
}

/**
 * One entry per person. Records that share a GitHub, Jira or email account are the same person: the
 * most complete one is kept, with the others listed in `duplicates`. The roster is not changed.
 */
export function peopleOnRoster(members = []) {
  const people = [];
  const byCompleteness = [...members].filter((m) => m?.id && m.displayName).sort((a, b) => completeness(b) - completeness(a));
  for (const m of byCompleteness) {
    const known = people.find((p) => [p.member, ...p.duplicates].some((r) => samePerson(r, m)));
    if (known) known.duplicates.push(m);
    else people.push({ member: m, duplicates: [] });
  }
  return people.sort((a, b) => a.member.displayName.localeCompare(b.member.displayName));
}

const ROLE_LEVELS = { junior: 'L3_JUNIOR', mid: 'L4_MID', 'mid-level': 'L4_MID', senior: 'L5_SENIOR', staff: 'L6_STAFF', principal: 'L7_PRINCIPAL' };

/**
 * The team a question is answered for, or null when the roster is empty.
 * @param {Array<object>} members roster rows
 * @param {string|null} [role] the person as the question describes them ("our senior developer")
 */
export function buildTeam(members, role = null) {
  const people = peopleOnRoster(members);
  if (people.length === 0) return null;
  const notes = [];
  const word = String(role || '').toLowerCase().match(/\b(junior|mid-level|mid|senior|staff|principal)\b/)?.[1];
  let ordered = people;
  if (word) {
    const matches = people.filter((p) => p.member.currentLevel === ROLE_LEVELS[word]);
    ordered = [...matches, ...people.filter((p) => !matches.includes(p))];
    notes.push(matches.length > 0
      ? `Recorded as ${word}: ${matches.map((p) => p.member.displayName).join(', ')} (listed first).`
      : `No one on the roster is recorded as ${word}, so this covers everyone.`);
  } else {
    notes.push('No engineer was named, so this covers everyone on the roster.');
  }
  const shown = ordered.slice(0, MAX_TEAM_MEMBERS);
  if (ordered.length > shown.length) {
    notes.push(`Showing ${shown.length} of ${ordered.length} people. Ask about anyone else by name.`);
  }
  for (const p of shown.filter((x) => x.duplicates.length > 0)) {
    notes.push(`${p.duplicates.map((d) => d.displayName).join(', ')} and ${p.member.displayName} share an account, so they are shown as one person. Check both entries in Admin → Team.`);
  }
  return { people: shown, notes };
}

/** Run `fn` for every item, a few at a time. */
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Run a domain tool for each person and combine the results into one tool result.
 * One person's failure is shown in the report; it does not stop the others.
 * @param {{ tool: object, args: object, report: Function, team: object, timeoutMs: number }} params
 */
export async function runForTeam({ tool, args, report, team, timeoutMs }) {
  const perPersonMs = Math.floor(timeoutMs / Math.ceil(team.people.length / PARALLEL_MEMBERS));
  const results = await mapLimited(team.people, PARALLEL_MEMBERS, async (person) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${perPersonMs}ms`)), perPersonMs);
    });
    try {
      const res = await Promise.race([tool.invoke({ ...args, engineer_id: person.member.id }), timeout]);
      return { ...person, status: res?.status || 'UNKNOWN', data: res?.data || null, provenance: res?.provenance || [], stale: !!res?.staleDataWarning };
    } catch (err) {
      warn({ module: 'teamReport', tool: tool.name, err: err?.message }, 'Tool failed for one person');
      return { ...person, status: 'FAILED', data: null, provenance: [], stale: false };
    } finally {
      clearTimeout(timer);
    }
  });
  const ok = results.filter((r) => r.status === 'SUCCESS' && r.data);
  if (ok.length === 0) {
    return { status: results[0]?.status === 'DISABLED' ? 'DISABLED' : 'FAILED', data: null, provenance: [], error: 'no result for anyone on the roster' };
  }
  const provenance = results.flatMap((r) => r.provenance);
  return {
    status: 'SUCCESS',
    data: await report(results, team),
    provenance,
    // A source missing for someone is written next to that person; only cached results need the general note.
    staleDataWarning: provenance.some((p) => p.dataSource === 'redis_cache'),
  };
}

const cell = (text) => String(text).replace(/\|/g, '\\|');
const levelText = (level) => (level ? normalizeLevel(level).replace(/_/g, ' ') : 'not recorded');
const linkText = (text) => String(text).replace(/[[\]]/g, '');
const link = ({ label, url }) => (url ? `[${linkText(label)}](${url})` : label);
const notesBlock = (notes) => notes.map((n) => `> ${n}`).join('\n>\n');

/** Meetings of exactly two people: this person and the owner. Null when no calendar was read. */
function oneOnOnes(events, member, owner) {
  if (!Array.isArray(events) || events.length === 0 || !owner) return null;
  const mine = emailsOf(owner);
  const theirs = emailsOf(member);
  return events.filter((e) => {
    const who = (e.attendees || []).map((a) => norm(typeof a === 'string' ? a : a?.email));
    return who.length === 2 && who.some((w) => mine.includes(w)) && who.some((w) => theirs.includes(w));
  }).length;
}

/** Career growth for the team: one table, then what to do for each person. */
export async function peopleTeamReport(results, team) {
  const owner = await identityService.getOwnerMember().catch(swallow('agent.teamReport.owner', null));
  const members = results.map(({ member, duplicates, status, data }) => {
    const metrics = data?.metrics || {};
    const isOwner = !!owner && [member, ...duplicates].some((m) => m.id === owner.id);
    return {
      name: member.displayName,
      failed: status !== 'SUCCESS',
      current_level: member.currentLevel ? normalizeLevel(member.currentLevel) : null,
      target_level: member.targetLevel ? normalizeLevel(member.targetLevel) : null,
      promotion_readiness_score: metrics.promotion_readiness_score ?? null,
      promotion_verdict: metrics.promotion_verdict || null,
      skills_assessed: !!metrics.skills_assessed,
      skill_gaps: data?.skill_matrix_gaps || [],
      weekly_meeting_hours: data?.weekly_meeting_hours ?? null,
      one_on_ones: isOwner ? null : oneOnOnes(data?.today_schedule, member, owner),
      is_owner: isOwner,
      career_docs: data?.career_docs || [],
    };
  });

  const rows = members.map((m) => {
    if (m.failed) return `| **${cell(m.name)}** | could not be read | — | — | — | — |`;
    const readiness = m.promotion_readiness_score === null ? 'not assessed' : `${m.promotion_readiness_score}% (${m.promotion_verdict.replace(/_/g, ' ').toLowerCase()})`;
    const gaps = m.skills_assessed ? (m.skill_gaps.length > 0 ? `${m.skill_gaps.length}` : 'none') : 'not assessed';
    const meetings = m.weekly_meeting_hours === null ? 'no calendar data' : `${m.weekly_meeting_hours} h`;
    const pair = m.is_owner ? '— (you)' : m.one_on_ones === null ? 'no calendar data' : `${m.one_on_ones}`;
    return `| **${cell(m.name)}** | ${levelText(m.current_level)} → ${levelText(m.target_level)} | ${readiness} | ${gaps} | ${meetings} | ${pair} |`;
  });

  const sections = members.filter((m) => !m.failed).map((m) => {
    const missing = [
      ...(m.current_level ? [] : ['current level']),
      ...(m.target_level ? [] : ['target level']),
      ...(m.skills_assessed ? [] : ['skill ratings']),
    ];
    const lines = [
      m.skill_gaps.length > 0 ? `- **Skill gaps**: ${m.skill_gaps.join(', ')}` : null,
      `- **Notion pages matching their name**: ${m.career_docs.length > 0 ? m.career_docs.map((d) => link({ label: d.title, url: d.url })).join(', ') : 'none found'}`,
      missing.length > 0 ? `- **To assess readiness**: add ${missing.join(', ')} in **Admin → Team**` : null,
    ].filter(Boolean);
    return `#### ${m.name}\n${lines.join('\n')}`;
  });

  return {
    mode: 'ANALYZE',
    team_members: members,
    summary: `### 🎯 Career Growth: Team\n\n${notesBlock(team.notes)}\n\n`
      + '| Engineer | Level → target | Promotion readiness | Skill gaps | Meetings, next 7 days | 1-on-1s with you |\n| :--- | :--- | :--- | :--- | :--- | :--- |\n'
      + `${rows.join('\n')}\n\n${sections.join('\n\n')}\n\nName one engineer to see the full scorecard.`,
  };
}

/** SBI feedback starting points for the team: real work and past feedback, never a made-up observation. */
export async function sbiTeamReport(results, team) {
  const members = await Promise.all(results.map(async ({ member, duplicates, status, data }) => {
    const ids = [member, ...duplicates].map((m) => m.id);
    const saved = (await Promise.all(ids.map((id) => databaseService.getSbiRecords(id).catch(swallow('agent.teamReport.sbiRecords', []))))).flat();
    const newest = saved.map((r) => new Date(r.created_at)).filter((d) => !Number.isNaN(d.getTime())).sort((a, b) => b - a)[0];
    return {
      name: member.displayName,
      failed: status !== 'SUCCESS',
      pull_requests: data?.artifacts?.pull_requests ?? null,
      tickets: data?.artifacts?.tickets ?? null,
      notes: data?.artifacts?.notes ?? null,
      saved_feedback: saved.length,
      last_feedback: newest ? newest.toISOString().slice(0, 10) : null,
    };
  }));
  const list = (items) => (items === null ? 'not available' : items.length > 0 ? items.map(link).join(', ') : 'none found');
  const sections = members.map((m) => (m.failed ? `#### ${m.name}\n- Could not be read.` : `#### ${m.name}
- **Recent pull requests**: ${list(m.pull_requests)}
- **Recent tickets**: ${list(m.tickets)}
- **1-on-1 notes**: ${list(m.notes)}
- **Past feedback**: ${m.saved_feedback > 0 ? `${m.saved_feedback} saved, latest ${m.last_feedback || 'date unknown'}` : 'none saved'}
- **Your observation**: _to add: what you saw, when, and its effect_`));
  return {
    mode: 'ANALYZE',
    team_members: members,
    summary: `### 🎯 Situation-Behavior-Impact (SBI) Feedback: Team\n\n${notesBlock(team.notes)}\n\n${sections.join('\n\n')}\n\n`
      + 'To draft feedback, send one name with what you saw, for example "Feedback for [name]: missed the review deadline on Tuesday, which delayed the release". Nothing was saved.',
  };
}
