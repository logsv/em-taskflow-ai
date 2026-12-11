import React, { useState } from 'react';
import { Button } from '../ui';
import './ActionHubHeader.css';

/** When the last audit ran, from its timestamp only. No timestamp means no audit has run. */
export function formatLastAudit(dateInput) {
  if (!dateInput) return 'No audit yet';
  const date = new Date(dateInput);
  if (isNaN(date.getTime())) return 'No audit yet';
  const diffMin = Math.floor((Date.now() - date.getTime()) / 60000);
  if (diffMin < 1) return 'Last audit just now';
  if (diffMin < 60) return `Last audit ${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Last audit ${diffHours}h ago`;
  return `Last audit ${date.toLocaleDateString()}`;
}

/**
 * Clean, decision-oriented Action Hub Header
 */
export function ActionHubHeader({
  lastAuditAt,
  healthScore = null,
  isAuditing,
  onTriggerAudit,
  onSendToSlack,
  onOpenWeeklyBrief,
  onOpenAdmin,
  onBackToChat,
}) {
  const syncLabel = formatLastAudit(lastAuditAt);
  const healthLabel = healthScore === null || healthScore === undefined ? 'Health: not enough data' : `Health ${healthScore}/100`;

  return (
    <header className="ah-header">
      {/* Top Navigation Row */}
      <div className="ah-header-top-row">
        <button
          type="button"
          className="ah-back-to-chat-btn"
          onClick={onBackToChat}
          title="Return to Chat & Assistant"
        >
          <span className="ah-back-arrow" aria-hidden="true">←</span>
          <span>Chat</span>
        </button>

        <div className="ah-header-top-actions">
          <button
            type="button"
            className="ah-header-admin-link"
            onClick={onOpenAdmin}
            title="Open Administrative & System Ops Portal"
          >
            <span>Admin Portal</span>
            <span aria-hidden="true" className="ah-external-icon">↗</span>
          </button>
        </div>
      </div>

      {/* Main Title & Action Bar */}
      <div className="ah-header-main-row">
        <div className="ah-header-identity">
          <h1 className="ah-header-title">Today</h1>
          <p className="ah-header-subtitle">
            {syncLabel} · {healthLabel}
          </p>
        </div>

        <div className="ah-header-controls">
          {onOpenWeeklyBrief && (
            <Button
              variant="primary"
              size="md"
              icon={<span aria-hidden="true">🗒</span>}
              onClick={onOpenWeeklyBrief}
              title="This week's brief from stored audits and action items"
            >
              Weekly brief
            </Button>
          )}

          <Button
            variant="ghost"
            size="md"
            icon={<span aria-hidden="true">💬</span>}
            onClick={onSendToSlack}
            title="Dispatch executive scorecard to Slack channels"
          >
            Send to Slack
          </Button>

          <Button
            variant="ghost"
            size="md"
            icon={!isAuditing ? <span aria-hidden="true">🚀</span> : null}
            loading={isAuditing}
            onClick={onTriggerAudit}
            title="Execute on-demand multi-agent audit across GitHub, Jira, Slack, and Notion"
          >
            {isAuditing ? 'Running audit…' : 'Run audit'}
          </Button>
        </div>
      </div>
    </header>
  );
}

export default ActionHubHeader;
