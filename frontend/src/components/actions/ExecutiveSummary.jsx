import React, { useState, useRef, useEffect } from 'react';
import { Card } from '../ui';
import './ExecutiveSummary.css';

/**
 * Redesigned Decision-Oriented Executive Summary (4 KPI Cards)
 */
export function ExecutiveSummary({
  summary,
  actionItems = [],
  sopData,
  onSelectSeverityFilter,
  onSelectStatusFilter,
  activeSeverityFilter,
  activeStatusFilter,
}) {
  const [showHealthPopover, setShowHealthPopover] = useState(false);
  const popoverRef = useRef(null);

  const criticalPending = summary?.summary?.criticalPending ?? 0;
  const warningPending = summary?.summary?.warningPending ?? 0;
  const needsAttentionCount = criticalPending + warningPending;

  // Determine overdue count based on real items in actionItems
  const overdueCount = actionItems.filter(
    (i) =>
      i.status === 'PENDING' &&
      (i.severity === 'CRITICAL' ||
        i.title?.toLowerCase().includes('overdue') ||
        i.title?.toLowerCase().includes('stalled'))
  ).length;

  // Derive oldest age note
  const oldestCritical = actionItems.find((i) => i.severity === 'CRITICAL' && i.status === 'PENDING');
  let oldestNote = 'Review & 1-on-1 SLAs';
  if (oldestCritical) {
    oldestNote = 'Past the 24h target';
  }

  const healthScore = summary?.healthScore ?? null;
  const m = summary?.metrics || {};
  const fmt = (v, suffix = '') => (v === null || v === undefined || v === '' ? 'n/a' : `${v}${suffix}`);
  const healthSeverity = healthScore === null ? 'info' : healthScore >= 85 ? 'success' : healthScore >= 65 ? 'warning' : 'critical';
  // One failed check out of four is not "0% compliant": show how many were checked and passed.
  const checkedRules = (sopData?.rules || []).filter((r) => r.status !== 'NOT_CHECKED');
  const sopNote = checkedRules.length
    ? `${checkedRules.filter((r) => r.status === 'PASS').length} of ${checkedRules.length} checked passed`
    : 'not checked';

  // Close popover on outside click
  useEffect(() => {
    if (!showHealthPopover) return;
    const handler = (e) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target)) {
        setShowHealthPopover(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showHealthPopover]);

  return (
    <section className="ah-summary-grid" aria-label="Executive Summary Metrics">
      {/* 1. Needs Attention Card */}
      <Card
        interactive
        severity={criticalPending > 0 ? 'critical' : 'warning'}
        selected={activeSeverityFilter === 'CRITICAL' || activeStatusFilter === 'PENDING'}
        onClick={() => {
          if (onSelectSeverityFilter) {
            onSelectSeverityFilter(activeSeverityFilter === 'CRITICAL' ? 'ALL' : 'CRITICAL');
          }
        }}
        className="ah-summary-card"
        title="Click to filter actions needing attention"
      >
        <div className="ah-summary-card-header">
          <span className="ah-summary-card-label">Needs Attention</span>
          <span className="ah-summary-card-icon" aria-hidden="true">🚨</span>
        </div>
        <div className="ah-summary-card-val">{needsAttentionCount}</div>
        <div className="ah-summary-card-sub">
          <strong className="text-critical">{criticalPending} critical</strong> · {warningPending} warnings
        </div>
      </Card>

      {/* 2. Overdue Items Card */}
      <Card
        interactive
        severity="warning"
        selected={activeSeverityFilter === 'WARNING'}
        onClick={() => {
          if (onSelectSeverityFilter) {
            onSelectSeverityFilter(activeSeverityFilter === 'WARNING' ? 'ALL' : 'WARNING');
          }
        }}
        className="ah-summary-card"
        title="Click to filter warning & overdue items"
      >
        <div className="ah-summary-card-header">
          <span className="ah-summary-card-label">Overdue</span>
          <span className="ah-summary-card-icon" aria-hidden="true">⏱️</span>
        </div>
        <div className="ah-summary-card-val">{overdueCount}</div>
        <div className="ah-summary-card-sub">
          <span>{oldestNote}</span>
        </div>
      </Card>

      {/* 3. Engineering Health Card (with breakdown popover) */}
      <div className="ah-health-card-wrapper" ref={popoverRef}>
        <Card
          interactive
          severity={healthSeverity}
          onClick={() => setShowHealthPopover(!showHealthPopover)}
          className="ah-summary-card"
          title="Click to view full Engineering Health breakdown"
        >
          <div className="ah-summary-card-header">
            <span className="ah-summary-card-label">Engineering Health</span>
            <span className="ah-summary-card-caret" aria-hidden="true">▾</span>
          </div>
          <div className="ah-summary-card-val">
            {healthScore === null ? 'Not enough data' : healthScore}{healthScore !== null && <span className="ah-val-denom">/100</span>}
          </div>
          <div className="ah-summary-card-sub">
            DORA tier: {fmt(m.doraTier)} · SOP: {sopNote}
          </div>
        </Card>

        {showHealthPopover && (
          <div className="ah-health-popover" role="dialog" aria-label="Engineering Health Breakdown">
            <div className="ah-popover-header">
              <strong>Engineering Health Breakdown</strong>
              <button
                type="button"
                className="ah-popover-close-btn"
                onClick={() => setShowHealthPopover(false)}
                aria-label="Close breakdown"
              >
                ×
              </button>
            </div>
            <div className="ah-popover-rows">
              <div className="ah-popover-row">
                <span>🚀 DORA Velocity:</span>
                <strong>{fmt(m.doraTier)}</strong>
              </div>
              <div className="ah-popover-row">
                <span>⏱️ PR age:</span>
                <strong>{fmt(m.avgPrReviewWaitHours, 'h')} avg ({fmt(m.stalledPrsCount)} stalled)</strong>
              </div>
              <div className="ah-popover-row">
                <span>👥 1-on-1 Cadence:</span>
                <strong>{fmt(m.overdue1on1sCount)} overdue</strong>
              </div>
              <div className="ah-popover-row">
                <span>🎯 Sprint Pacing:</span>
                <strong>{fmt(m.sprintPacingPct, '%')}</strong>
              </div>
              <div className="ah-popover-row">
                <span>🛡️ SOP checks:</span>
                <strong>{sopNote}</strong>
              </div>
            </div>
            <div className="ah-popover-footer">
              <small>Calculated durably via Temporal 4-hour background audit.</small>
            </div>
          </div>
        )}
      </div>

      {/* 4. Automation & Cron Card */}
      <Card
        severity="info"
        className="ah-summary-card"
      >
        <div className="ah-summary-card-header">
          <span className="ah-summary-card-label">Automation</span>
          <span className="ah-summary-card-icon" aria-hidden="true">⚡</span>
        </div>
        <div className="ah-summary-card-val ah-val-sm">4h Cron</div>
        <div className="ah-summary-card-sub">
          <span>Runs every 4 hours</span>
        </div>
      </Card>
    </section>
  );
}

export default ExecutiveSummary;
