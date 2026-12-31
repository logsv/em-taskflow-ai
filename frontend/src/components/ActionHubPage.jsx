import React, { useState, useEffect, useCallback } from 'react';
import ActionHubHeader from './actions/ActionHubHeader.jsx';
import ExecutiveSummary from './actions/ExecutiveSummary.jsx';
import Inbox from './actions/Inbox.jsx';
import SpaceHealth from './actions/SpaceHealth.jsx';
import { buildInbox, isOpenItem } from './actions/inbox.js';
import { useInbox } from './actions/useInbox.js';
import ActionDetailsDrawer from './actions/ActionDetailsDrawer.jsx';
import WeeklyBriefModal from './actions/WeeklyBriefModal.jsx';
import { waitForAudit } from './actions/waitForAudit.js';
import { Button } from './ui';
import { apiUrl } from '../services/apiClient.js';
import logger from '../utils/logger.js';
import './ActionHubPage.css';

/** Show a metric, or n/a when it was not measured (never a placeholder number). */
export function fmtMetric(value, suffix = '') {
  return value === null || value === undefined || value === '' ? 'n/a' : `${value}${suffix}`;
}

const RULE_STATUS_LABEL = { PASS: '🟢 PASS', WARN: '⚠️ WARN', FAIL: '🔴 FAIL', NOT_CHECKED: 'Not checked' };

/** How an audit run was started. */
export function auditTriggerLabel(triggeredBy) {
  if (triggeredBy === 'CRON_4H') return '⏱ Scheduled';
  if (triggeredBy === 'STARTUP') return '🔄 On startup';
  return '⚡ On-Demand';
}

/** Which areas an audit run really read, from its stored figures. */
export function auditAreas(run) {
  const has = (v) => v !== null && v !== undefined;
  return [
    { label: '📦 PR delivery', measured: has(run.deliverySummary?.openPrsCount) },
    { label: '🚀 DORA', measured: run.doraSummary?.measured === true },
    { label: '👥 1-on-1s', measured: has(run.peopleSummary?.cadenceHealth) },
    { label: '📊 Sprint', measured: has(run.sprintOkrSummary?.totalPoints) },
    { label: '🛡️ SOP', measured: has(run.sopSummary?.complianceScore) },
  ];
}

export default function ActionHubPage({ onBackToChat, onOpenAdmin, onOpenPerson }) {
  const [activeTab, setActiveTab] = useState('inbox'); // 'inbox' | 'sop' | 'people' | 'spaces' | 'performance' | 'history'
  const inbox = useInbox();
  const { reload: reloadInbox } = inbox;
  const [summary, setSummary] = useState(null);
  const [auditRuns, setAuditRuns] = useState([]);
  const [sopData, setSopData] = useState(null);
  const [teamMembers, setTeamMembers] = useState([]);
  const [slackChannels, setSlackChannels] = useState([]);
  const [ownerName, setOwnerName] = useState('');
  
  const [isAuditing, setIsAuditing] = useState(false);
  const [auditMessage, setAuditMessage] = useState('');
  const [showWeeklyBrief, setShowWeeklyBrief] = useState(false);

  // Modals & Drawers
  const [inspectingItem, setInspectingItem] = useState(null);
  const [resolvingItem, setResolvingItem] = useState(null);
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [isSavingResolution, setIsSavingResolution] = useState(false);
  const [resolutionError, setResolutionError] = useState('');

  // Slack Dispatch Modal State
  const [showSlackModal, setShowSlackModal] = useState(false);
  const [slackTargetChannel, setSlackTargetChannel] = useState('#engineering-leadership');
  const [slackDispatchMode, setSlackDispatchMode] = useState('consolidated'); // 'consolidated' | 'threaded_subsections'
  const [slackCustomNote, setSlackCustomNote] = useState('');
  const [isDispatchingSlack, setIsDispatchingSlack] = useState(false);
  const [slackDispatchResult, setSlackDispatchResult] = useState(null);

  // Action Nudge Modal State
  const [nudgingItem, setNudgingItem] = useState(null);
  const [nudgeCustomNote, setNudgeCustomNote] = useState('');
  const [isSendingNudge, setIsSendingNudge] = useState(false);

  const fetchActionData = useCallback(async () => {
    try {
      const [summaryRes, runsRes, sopRes, teamRes, channelsRes] = await Promise.all([
        fetch(apiUrl('/actions/summary')),
        fetch(apiUrl('/actions/audit-runs?limit=10')),
        fetch(apiUrl('/actions/sop/compliance')),
        fetch(apiUrl('/admin/team')),
        fetch(apiUrl('/actions/slack/channels')),
      ]);

      if (summaryRes.ok) {
        const data = await summaryRes.json();
        setSummary(data);
      }
      if (runsRes.ok) {
        const data = await runsRes.json();
        setAuditRuns(data.runs || []);
      }
      if (sopRes.ok) {
        const data = await sopRes.json();
        setSopData(data);
      }
      if (teamRes.ok) {
        const data = await teamRes.json();
        setTeamMembers(data.members || []);
      }
      if (channelsRes.ok) {
        const data = await channelsRes.json();
        setSlackChannels(data.channels || []);
      }
    } catch (err) {
      logger.error('Failed to fetch EM Action Hub data', { error: err.message });
    }
  }, []);
  const reloadAll = () => Promise.all([fetchActionData(), reloadInbox()]);

  useEffect(() => {
    fetchActionData();
  }, [fetchActionData]);

  useEffect(() => {
    fetch(apiUrl('/admin/team/owner'))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setOwnerName(data?.owner?.displayName || ''))
      .catch((err) => logger.warn('Failed to load the owner profile', { error: err.message }));
  }, []);
  const completedBy = ownerName || 'Signed-in owner';

  // Trigger Autonomous Audit
  const handleTriggerAudit = async () => {
    try {
      setIsAuditing(true);
      setAuditMessage('🚀 Initiating autonomous audit across DORA, Jira, GitHub, Slack, and Notion...');
      const res = await fetch(apiUrl('/actions/audit/trigger'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'consolidated' }),
      });
      const data = await res.json();
      if (res.ok) {
        await waitForAudit(data.workflowId);
        await reloadAll();
        setAuditMessage('✅ Audit finished. New risks appear here once their cause has been looked into.');
      } else {
        setAuditMessage(`⚠️ Audit error: ${data.error || 'Unknown error'}`);
      }
    } catch (err) {
      setAuditMessage(`⚠️ Audit failed: ${err.message}`);
    } finally {
      setIsAuditing(false);
      setTimeout(() => setAuditMessage(''), 5000);
    }
  };

  const showMessage = (text) => {
    setAuditMessage(text);
    setTimeout(() => setAuditMessage(''), 5000);
  };

  // Send a JSON body and reload. Returns { data } on success or { error } with a message to show.
  const sendUpdate = async (path, method, body) => {
    try {
      const res = await fetch(apiUrl(path), {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { error: data.error || `Update failed (${res.status})` };
      await reloadAll();
      return { data };
    } catch (err) {
      logger.error('Failed to update action items', { error: err.message });
      return { error: err.message };
    }
  };

  const completeItem = async (item, notes) => {
    const { error } = await sendUpdate(`/actions/${item.id}`, 'PATCH', {
      status: 'COMPLETED', resolutionNotes: notes, completedBy,
    });
    return error || null;
  };

  // Status transitions. Completing and dismissing ask for notes first.
  const askForNotes = (target, targetStatus) => {
    setResolvingItem({ ...target, targetStatus });
    setResolutionNotes('');
    setResolutionError('');
  };

  const handleUpdateStatus = async (item, newStatus) => {
    if (newStatus === 'COMPLETED' || newStatus === 'DISMISSED') {
      askForNotes(item, newStatus);
      return;
    }
    const error = await handlePatchItem(item, { status: newStatus });
    if (error) showMessage(`⚠️ ${error}`);
  };

  const handleConfirmResolution = async () => {
    if (!resolvingItem) return;
    const notes = resolutionNotes.trim();
    setIsSavingResolution(true);
    setResolutionError('');
    let error;
    if (resolvingItem.targetStatus === 'DISMISSED') {
      // The backend requires a reason to dismiss (it no longer counts against the health score).
      ({ error } = await sendUpdate(`/actions/${resolvingItem.id}`, 'PATCH', { status: 'DISMISSED', dismissedReason: notes }));
    } else {
      error = await completeItem(resolvingItem, notes);
    }
    setIsSavingResolution(false);
    if (error) {
      setResolutionError(error);
      return;
    }
    // The drawer would keep showing the old status.
    setInspectingItem(null);
    setResolvingItem(null);
    setResolutionNotes('');
  };

  // Lifecycle patch (snooze, due date). Returns an error message, or null on success.
  const handlePatchItem = async (item, patch) => {
    const { data, error } = await sendUpdate(`/actions/${item.id}`, 'PATCH', patch);
    if (error) return error;
    if (data.item) setInspectingItem((cur) => (cur && cur.id === item.id ? { ...cur, ...data.item } : cur));
    return null;
  };

  // Slack Dispatch Execution
  const handleDispatchToSlack = async () => {
    try {
      setIsDispatchingSlack(true);
      const res = await fetch(apiUrl('/actions/slack/dispatch'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: slackTargetChannel,
          mode: slackDispatchMode,
          customNote: slackCustomNote,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setSlackDispatchResult({
          success: true,
          message: data.message || `Briefing posted to ${slackTargetChannel}!`,
        });
        setTimeout(() => {
          setShowSlackModal(false);
          setSlackDispatchResult(null);
        }, 2000);
      } else {
        setSlackDispatchResult({
          success: false,
          message: data.error || 'Failed to dispatch to Slack',
        });
      }
    } catch (err) {
      setSlackDispatchResult({ success: false, message: err.message });
    } finally {
      setIsDispatchingSlack(false);
    }
  };

  // Individual Action Item Nudge
  const handleSendNudge = async () => {
    if (!nudgingItem) return;
    try {
      setIsSendingNudge(true);
      const res = await fetch(apiUrl(`/actions/${nudgingItem.id}/nudge`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customNote: nudgeCustomNote,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setAuditMessage(`💬 Nudge dispatched to ${nudgingItem.assigneeName || 'engineer'} on Slack!`);
        setNudgingItem(null);
        setNudgeCustomNote('');
      } else {
        setAuditMessage(`⚠️ Nudge failed: ${data.error || 'Unknown error'}`);
      }
    } catch (err) {
      setAuditMessage(`⚠️ Nudge failed: ${err.message}`);
    } finally {
      setIsSendingNudge(false);
      setTimeout(() => setAuditMessage(''), 4000);
    }
  };

  const nudge = (item) => {
    setNudgingItem(item);
    setNudgeCustomNote(`Hi ${item.assigneeName || 'team'}, please look into: ${item.title}`);
  };

  const waitingCount = inbox.risks.status === 'ok' ? buildInbox(inbox.risks.items, []).waiting.length : null;
  const openItems = inbox.items.status === 'ok' ? inbox.items.items.filter(isOpenItem) : null;
  const healthScore = summary?.healthScore ?? null;
  const metrics = summary?.metrics || null;

  return (
    <div className="action-hub-page">
      {/* 1. TOP HEADER & EM CONTROLS */}
      <ActionHubHeader
        lastAuditAt={summary?.lastAuditAt}
        isAuditing={isAuditing}
        onTriggerAudit={handleTriggerAudit}
        onSendToSlack={() => setShowSlackModal(true)}
        onOpenWeeklyBrief={() => setShowWeeklyBrief(true)}
        onOpenAdmin={onOpenAdmin}
        onBackToChat={onBackToChat}
      />

      {/* Notification Toast */}
      {auditMessage && (
        <div className="audit-notification-banner" role="status">
          <span>{auditMessage}</span>
        </div>
      )}

      {/* 2. DECISION-ORIENTED EXECUTIVE SUMMARY */}
      <ExecutiveSummary
        summary={summary}
        waitingCount={waitingCount}
        openItems={openItems}
        sopData={sopData}
      />

      {/* 3. TABS NAVIGATION */}
      <nav className="action-hub-tabs">
        <button
          type="button"
          className={`tab-btn ${activeTab === 'inbox' ? 'active' : ''}`}
          onClick={() => setActiveTab('inbox')}
        >
          📥 Inbox{waitingCount ? ` (${waitingCount} waiting)` : ''}
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'sop' ? 'active' : ''}`}
          onClick={() => setActiveTab('sop')}
        >
          🛡️ SOP & Architecture Matrix ({sopData?.totalRules ?? 0})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'people' ? 'active' : ''}`}
          onClick={() => setActiveTab('people')}
        >
          👥 Team Cadence & People Pulse ({teamMembers.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'spaces' ? 'active' : ''}`}
          onClick={() => setActiveTab('spaces')}
        >
          🩺 Space Health
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'performance' ? 'active' : ''}`}
          onClick={() => setActiveTab('performance')}
        >
          📊 Sprint & DORA Velocity
        </button>
        <button
          type="button"
          className={`tab-btn ${activeTab === 'history' ? 'active' : ''}`}
          onClick={() => setActiveTab('history')}
        >
          ⏱️ Audit Run History ({auditRuns.length})
        </button>
      </nav>

      {/* TAB 1: INBOX */}
      {activeTab === 'inbox' && (
        <Inbox
          risks={inbox.risks}
          items={inbox.items}
          channels={slackChannels.map((c) => `#${c.name}`)}
          onAnswer={(risk, answer) => inbox.answer(risk, { ...answer, approver: completedBy })}
          onDone={(item) => handleUpdateStatus(item, 'COMPLETED')}
          onDismiss={(item) => handleUpdateStatus(item, 'DISMISSED')}
          onDetails={setInspectingItem}
          onRetry={reloadInbox}
        />
      )}

      {activeTab === 'spaces' && <SpaceHealth />}

      {/* TAB 2: SOP & ARCHITECTURE GOVERNANCE */}
      {activeTab === 'sop' && (
        <div className="sop-tab-container">
          <div className="sop-header-card">
            <div className="sop-header-info">
              <h2>🛡️ ADR Architecture & Engineering SOP Governance</h2>
              <p>
                Team standards and what the latest audit could check. Rules without a data source stay "Not checked".
              </p>
            </div>
            <div className="sop-score-box">
              <span className="sop-score-val">{sopData?.checkedRules ?? 0} of {sopData?.totalRules ?? 0}</span>
              <span className="sop-score-lbl">Rules checked</span>
            </div>
          </div>

          <div className="sop-rules-list">
            {(sopData?.rules || []).map((rule) => (
              <div key={rule.id} className="sop-rule-card">
                <div className="rule-top">
                  <span className="rule-id">{rule.id}</span>
                  <span className="rule-cat">{rule.category}</span>
                  <span className={`rule-status-badge badge-${rule.status.toLowerCase()}`}>
                    {RULE_STATUS_LABEL[rule.status] || rule.status}
                  </span>
                  <span className="rule-impact">Impact: <strong>{rule.impact}</strong></span>
                </div>
                <h3 className="rule-title">{rule.title}</h3>
                <p className="rule-desc">{rule.description}</p>
                <div className="rule-footer">
                  <span className="last-checked-label">{rule.lastChecked ? `Last checked: ${new Date(rule.lastChecked).toLocaleString()}` : rule.details}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 3: TEAM ROSTER & PEOPLE PULSE (real roster only) */}
      {activeTab === 'people' && (
        <div className="people-tab-container">
          <div className="people-header-card">
            <div className="people-header-info">
              <h2>👥 Team Roster & 1-on-1 Cadence</h2>
              <p>Engineers from your team roster (Admin → Team). 1-on-1 history appears once Google Calendar is connected.</p>
            </div>
            <div className="people-kpi-pill">
              <span>Overdue 1-on-1s (last audit):</span>
              <strong>{fmtMetric(metrics?.overdue1on1sCount)}</strong>
            </div>
          </div>

          <div className="team-cadence-table-container">
            {teamMembers.length === 0 ? (
              <p className="sub-note">No team members yet. Add them in Admin → Team, or run team sync.</p>
            ) : (
              <table className="team-cadence-table">
                <thead>
                  <tr>
                    <th>Engineer</th>
                    <th>Level → Target</th>
                    <th>Tenure</th>
                    <th style={{ textAlign: 'right' }}>Quick EM Action</th>
                  </tr>
                </thead>
                <tbody>
                  {teamMembers.map((m) => (
                    <tr key={m.id}>
                      <td>
                        <div className="eng-identity-cell">
                          <span className="eng-avatar">👤</span>
                          <div>
                            <strong>{m.displayName}</strong>
                            {m.email && <small>{m.email}</small>}
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="level-badge">{m.currentLevel || 'level not set'} → {m.targetLevel || 'target not set'}</span>
                      </td>
                      <td>{m.tenureMonths ? `${m.tenureMonths} months` : 'not recorded'}</td>
                      <td style={{ textAlign: 'right' }}>
                        <Button size="sm" onClick={() => onOpenPerson(m.id)} ariaLabel={`Open work and 1:1 prep for ${m.displayName}`}>1:1 prep</Button>{' '}
                        <button
                          type="button"
                          className="btn-schedule-sync"
                          onClick={() => {
                            setSlackCustomNote(`Hi ${String(m.displayName || '').split(' ')[0]}, `);
                            setShowSlackModal(true);
                          }}
                        >
                          💬 Message on Slack
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: SPRINT & DORA VELOCITY (values from the latest audit run) */}
      {activeTab === 'performance' && (
        <div className="perf-tab-container">
          {!metrics ? (
            <p className="sub-note">No audit has run yet. Trigger an audit to compute delivery and sprint metrics.</p>
          ) : (
            <div className="perf-grid">
              <div className="perf-card">
                <h3>🚀 DORA & Delivery (last audit)</h3>
                <div className="perf-metrics-row">
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.deploymentFrequency, '/week')}</span>
                    <span className="metric-lbl">Deployment Frequency</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.mttrHours, 'h')}</span>
                    <span className="metric-lbl">Time to Restore (MTTR)</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.avgPrReviewWaitHours, 'h')}</span>
                    <span className="metric-lbl">Avg open PR age</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.stalledPrsCount)} / {fmtMetric(metrics.openPrsCount)}</span>
                    <span className="metric-lbl">Stalled / Open PRs</span>
                  </div>
                </div>
                <div className="tier-badge-row">
                  <span>DORA Tier:</span>
                  <span className="badge-elite">{fmtMetric(metrics.doraTier)}</span>
                </div>
              </div>

              <div className="perf-card">
                <h3>🎯 Sprint Progress (last audit)</h3>
                <div className="perf-metrics-row">
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.completedPoints)} / {fmtMetric(metrics.totalPoints)} SP</span>
                    <span className="metric-lbl">Story Points Completed</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.sprintPacingPct, '%')}</span>
                    <span className="metric-lbl">Sprint Pacing Rate</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-val">{fmtMetric(metrics.wipViolations)}</span>
                    <span className="metric-lbl">WIP Violations</span>
                  </div>
                </div>
                {Number.isFinite(Number(metrics.sprintPacingPct)) && metrics.sprintPacingPct !== null && (
                  <div className="progress-bar-container">
                    <div className="progress-bar-fill" style={{ width: `${Math.max(0, Math.min(100, Number(metrics.sprintPacingPct)))}%` }}></div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: AUDIT RUN HISTORY */}
      {activeTab === 'history' && (
        <div className="history-tab-container">
          <div className="history-timeline">
            {auditRuns.map((run) => (
              <div key={run.id} className="history-item">
                <div className="history-header">
                  <div className="history-header-left">
                    <span className="history-id">Audit Run #{run.id}</span>
                    <span className="history-trigger-badge">
                      {auditTriggerLabel(run.triggeredBy)}
                    </span>
                    {run.healthScore === null || run.healthScore === undefined ? (
                      <span className="history-score-badge">Health score: Not enough data</span>
                    ) : (
                      <span className={`history-score-badge ${run.healthScore >= 80 ? 'good' : 'warning'}`}>
                        Health Score: {run.healthScore}/100
                      </span>
                    )}
                  </div>
                  <span className="history-time">
                    {new Date(run.createdAt).toLocaleString(undefined, {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>

                <div className="history-domains-row">
                  {auditAreas(run).map((a) => (
                    <span key={a.label} className="history-domain-chip">{a.label}: <strong>{a.measured ? 'Measured' : 'Not measured'}</strong></span>
                  ))}
                </div>

                <div className="history-summary">
                  <pre>{run.summaryMarkdown || 'Audit execution completed successfully.'}</pre>
                </div>
              </div>
            ))}
            {auditRuns.length === 0 && (
              <div className="empty-state">
                <p>No audit runs recorded yet. Click "Run Audit" to trigger your first run.</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 4. MODALS & DRAWERS */}

      {/* A. SLACK DISPATCH MODAL */}
      {showSlackModal && (
        <div className="modal-overlay" onClick={() => setShowSlackModal(false)}>
          <div className="slack-dispatch-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div className="modal-title-left">
                <span className="slack-modal-icon">💬</span>
                <h3>Dispatch EM Briefing to Slack</h3>
              </div>
              <button className="modal-close-btn" onClick={() => setShowSlackModal(false)}>×</button>
            </div>

            <div className="modal-body">
              <div className="modal-field">
                <label>Target Slack Channel:</label>
                <select
                  value={slackTargetChannel}
                  onChange={(e) => setSlackTargetChannel(e.target.value)}
                  className="modal-select"
                >
                  <option value="#engineering-leadership">#engineering-leadership (Default)</option>
                  <option value="#dev-standup">#dev-standup</option>
                  <option value="#em-taskflow-alerts">#em-taskflow-alerts</option>
                  <option value="#engineering-retro">#engineering-retro</option>
                  {slackChannels.map((c) => (
                    <option key={c.id} value={`#${c.name}`}>#{c.name}</option>
                  ))}
                </select>
              </div>

              <div className="modal-field">
                <label>Dispatch Format:</label>
                <div className="dispatch-mode-options">
                  <label className="mode-radio-label">
                    <input
                      type="radio"
                      name="dispatchMode"
                      value="consolidated"
                      checked={slackDispatchMode === 'consolidated'}
                      onChange={() => setSlackDispatchMode('consolidated')}
                    />
                    <div>
                      <strong>Consolidated Executive Brief</strong>
                      <small>1 structured scorecard message with Health Score & top action items</small>
                    </div>
                  </label>

                  <label className="mode-radio-label">
                    <input
                      type="radio"
                      name="dispatchMode"
                      value="threaded_subsections"
                      checked={slackDispatchMode === 'threaded_subsections'}
                      onChange={() => setSlackDispatchMode('threaded_subsections')}
                    />
                    <div>
                      <strong>Threaded Breakdown (4 Subsections)</strong>
                      <small>1 parent overview + 4 threaded replies (Delivery, People, Sprint, SOP)</small>
                    </div>
                  </label>
                </div>
              </div>

              <div className="modal-field">
                <label>Optional Manager Note:</label>
                <textarea
                  className="modal-textarea"
                  rows={2}
                  placeholder="Add custom context for the team (e.g. 'Team, please address PR blockers before 4 PM standup')..."
                  value={slackCustomNote}
                  onChange={(e) => setSlackCustomNote(e.target.value)}
                />
              </div>

              {/* Live Preview Box */}
              <div className="slack-preview-box">
                <div className="preview-label">Live Slack Message Preview:</div>
                <div className="preview-content">
                  <p><strong>🟢 EM TaskFlow AI — Autonomous Engineering Health Audit</strong></p>
                  <p>Overall Health Score: <code>{healthScore === null || healthScore === undefined ? 'Not enough data' : `${healthScore}/100`}</code> | DORA Tier: <code>{fmtMetric(metrics?.doraTier)}</code> | Sprint Pacing: <code>{fmtMetric(metrics?.sprintPacingPct, '%')}</code></p>
                  <p>Overdue 1-on-1s: <code>{fmtMetric(metrics?.overdue1on1sCount)}</code> | Pending Actions: <code>{fmtMetric(summary?.summary?.pending)}</code></p>
                  {slackCustomNote && <p className="preview-memo"><em>"{slackCustomNote}"</em></p>}
                  <p>🔗 <em>&lt;http://localhost:3000/actions|Open in EM Action Hub ↗&gt;</em></p>
                </div>
              </div>

              {[['Sprint Pacing', metrics?.sprintPacingNote], ['Overdue 1-on-1s', metrics?.overdue1on1sNote]].map(([label, note]) => (
                note ? <p className="sub-note" key={label}>{label} is n/a: {note}</p> : null
              ))}

              {slackDispatchResult && (
                <div className={`modal-alert ${slackDispatchResult.success ? 'alert-success' : 'alert-error'}`}>
                  {slackDispatchResult.message}
                </div>
              )}
            </div>

            <div className="modal-footer">
              <button type="button" className="btn-secondary" onClick={() => setShowSlackModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={handleDispatchToSlack}
                disabled={isDispatchingSlack}
              >
                {isDispatchingSlack ? 'Posting to Slack...' : `💬 Post to ${slackTargetChannel}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* B. ACTION ITEM NUDGE MODAL */}
      {nudgingItem && (
        <div className="modal-overlay" onClick={() => setNudgingItem(null)}>
          <div className="resolution-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>💬 Send Slack Nudge</h3>
              <button className="modal-close-btn" onClick={() => setNudgingItem(null)}>×</button>
            </div>
            <div className="modal-item-title">
              <strong>{nudgingItem.title}</strong>
              <p>Assignee: 👤 @{nudgingItem.assigneeName || 'Unassigned'}</p>
            </div>
            <label className="modal-label">Slack Message Note:</label>
            <textarea
              className="modal-textarea"
              rows={3}
              value={nudgeCustomNote}
              onChange={(e) => setNudgeCustomNote(e.target.value)}
              placeholder="Add your note or talking point..."
            />
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setNudgingItem(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={handleSendNudge}
                disabled={isSendingNudge}
              >
                {isSendingNudge ? 'Sending...' : '💬 Send Reminder'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* C. RESOLUTION NOTES MODAL */}
      {resolvingItem && (
        <div className="modal-overlay" onClick={() => setResolvingItem(null)}>
          <div className="resolution-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{resolvingItem.targetStatus === 'COMPLETED' ? '✅ Resolve Action Item' : '🚫 Dismiss Action Item'}</h3>
              <button className="modal-close-btn" onClick={() => setResolvingItem(null)}>×</button>
            </div>
            <div className="modal-item-title">{resolvingItem.title}</div>
            <label className="modal-label" htmlFor="resolution-notes">
              {resolvingItem.targetStatus === 'DISMISSED' ? 'Reason for dismissing (required):' : 'Resolution Notes / Follow-up Details:'}
            </label>
            <textarea
              id="resolution-notes"
              className="modal-textarea"
              rows={3}
              placeholder={resolvingItem.targetStatus === 'DISMISSED' ? 'Why this does not need action...' : 'Document the resolution, unblocking steps, or rationale...'}
              value={resolutionNotes}
              onChange={(e) => setResolutionNotes(e.target.value)}
            />
            {resolutionError && <div className="modal-error" role="alert">{resolutionError}</div>}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setResolvingItem(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={handleConfirmResolution}
                disabled={isSavingResolution || (resolvingItem.targetStatus === 'DISMISSED' && resolutionNotes.trim().length < 3)}
              >
                {isSavingResolution ? 'Saving...' : resolvingItem.targetStatus === 'DISMISSED' ? 'Confirm Dismiss' : 'Confirm Resolution'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showWeeklyBrief && <WeeklyBriefModal onClose={() => setShowWeeklyBrief(false)} />}

      {/* D. ACTION ITEM DETAILS DRAWER */}
      {inspectingItem && (
        <ActionDetailsDrawer
          item={inspectingItem}
          onClose={() => setInspectingItem(null)}
          onUpdateStatus={handleUpdateStatus}
          onResolve={completeItem}
          onPatchItem={handlePatchItem}
          onNudge={nudge}
        />
      )}
    </div>
  );
}
