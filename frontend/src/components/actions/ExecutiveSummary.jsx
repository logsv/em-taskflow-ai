import React, { useState, useRef, useEffect } from 'react';
import { Card } from '../ui';
import './ExecutiveSummary.css';

/** What waits for the manager, and the health score of the last audit. Counts are null until they are read. */
export function ExecutiveSummary({
  summary,
  waitingCount,
  openItems,
  sopData,
}) {
  const [showHealthPopover, setShowHealthPopover] = useState(false);
  const popoverRef = useRef(null);

  const healthScore = summary?.healthScore ?? null;
  const m = summary?.metrics || {};
  const fmt = (v, suffix = '') => (v === null || v === undefined || v === '' ? 'n/a' : `${v}${suffix}`);
  const healthSeverity = healthScore === null ? 'info' : healthScore >= 85 ? 'success' : healthScore >= 65 ? 'warning' : 'critical';
  // One failed check out of four is not "0% compliant": show how many were checked and passed.
  const checkedRules = (sopData?.rules || []).filter((r) => r.status !== 'NOT_CHECKED');
  const severe = (severity) => openItems.filter((i) => i.severity === severity).length;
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
      <Card severity={waitingCount ? 'critical' : 'info'} className="ah-summary-card">
        <div className="ah-summary-card-header">
          <span className="ah-summary-card-label">Waiting for your decision</span>
        </div>
        <div className="ah-summary-card-val">{fmt(waitingCount)}</div>
        <div className="ah-summary-card-sub">Risks with a message to approve</div>
      </Card>

      <Card severity="warning" className="ah-summary-card">
        <div className="ah-summary-card-header">
          <span className="ah-summary-card-label">Open action items</span>
        </div>
        <div className="ah-summary-card-val">{fmt(openItems?.length)}</div>
        <div className="ah-summary-card-sub">{openItems && `${severe('CRITICAL')} critical, ${severe('WARNING')} warnings`}</div>
      </Card>

      {/* Engineering Health Card (with breakdown popover) */}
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

      {/* Automation & Cron Card */}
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
