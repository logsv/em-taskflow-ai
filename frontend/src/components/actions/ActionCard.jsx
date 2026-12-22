import React, { useState, useRef, useEffect } from 'react';
import { Card, Badge, Button, IconButton } from '../ui';
import { ageNote, hasAssignee, primaryAction, runPrimaryAction } from './primaryAction.js';
import './ActionCard.css';

/**
 * Standardized, Scannable Action Card Component for Kanban & Grid Views
 */
export function ActionCard({
  item,
  onInspect,
  onUpdateStatus,
  onNudge,
  isSelected = false,
  onToggleSelect,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);

  // Close menu on outside click
  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  const sevNorm = (item.severity || 'info').toLowerCase();
  const statusNorm = (item.status || 'pending').toLowerCase();

  const primary = primaryAction(item);
  const slaNote = ageNote(item);

  return (
    <Card
      severity={sevNorm}
      selected={isSelected}
      className={`ah-kanban-card ah-kanban-card-${statusNorm}`}
      padding="sm"
    >
      {/* 1. Header: Selection, Severity, Category, Overflow Menu */}
      <div className="ah-kcard-header">
        <div className="ah-kcard-header-left">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={(e) => {
              e.stopPropagation();
              onToggleSelect && onToggleSelect(item.id);
            }}
            className="ah-kcard-checkbox"
            aria-label={`Select action ${item.title}`}
          />
          <Badge variant={sevNorm} dot size="sm">
            {item.severity}
          </Badge>
          <Badge variant="neutral" size="sm">
            {item.category?.replace('_', ' ')}
          </Badge>
        </div>

        {/* Overflow Menu */}
        <div className="ah-kcard-menu-wrapper" ref={menuRef}>
          <IconButton
            icon="⋯"
            ariaLabel={`More actions for ${item.title}`}
            title="More actions"
            size="sm"
            variant="ghost"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(!menuOpen);
            }}
          />
          {menuOpen && (
            <div className="ah-kcard-dropdown" role="menu" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="ah-kcard-menu-item"
                onClick={() => {
                  setMenuOpen(false);
                  onInspect(item);
                }}
                role="menuitem"
              >
                🔍 Inspect Details
              </button>
              {item.status !== 'IN_PROGRESS' && (
                <button
                  type="button"
                  className="ah-kcard-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onUpdateStatus(item, 'IN_PROGRESS');
                  }}
                  role="menuitem"
                >
                  ⏳ Mark In Progress
                </button>
              )}
              {item.status !== 'COMPLETED' && (
                <button
                  type="button"
                  className="ah-kcard-menu-item text-success"
                  onClick={() => {
                    setMenuOpen(false);
                    onUpdateStatus(item, 'COMPLETED');
                  }}
                  role="menuitem"
                >
                  ✅ Mark Done (with Notes)
                </button>
              )}
              <button
                type="button"
                className="ah-kcard-menu-item text-slack"
                onClick={() => {
                  setMenuOpen(false);
                  onNudge(item);
                }}
                role="menuitem"
              >
                💬 Nudge on Slack
              </button>
              {item.status !== 'DISMISSED' && (
                <button
                  type="button"
                  className="ah-kcard-menu-item text-danger"
                  onClick={() => {
                    setMenuOpen(false);
                    onUpdateStatus(item, 'DISMISSED');
                  }}
                  role="menuitem"
                >
                  🚫 Dismiss Action
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 2. Title & Problem Description */}
      <div
        className="ah-kcard-body"
        onClick={() => onInspect(item)}
        role="button"
        tabIndex={0}
        aria-label={`Inspect action details: ${item.title}`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onInspect(item);
          }
        }}
      >
        <h4 className="ah-kcard-title" title={item.title}>
          {item.title}
        </h4>
        <p className="ah-kcard-desc">{item.description}</p>
      </div>

      {/* 3. Metadata Row: SLA Tag & Assignee */}
      <div className="ah-kcard-meta-row">
        {slaNote ? (
          <span className="ah-kcard-sla-pill" title="Time elapsed / SLA status">
            {slaNote}
          </span>
        ) : (
          <span className="ah-kcard-date-tag">
            {new Date(item.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
          </span>
        )}

        {hasAssignee(item) && (
          <span className="ah-kcard-owner-pill" title={`Assigned to ${item.assigneeName}`}>
            👤 @{item.assigneeName}
          </span>
        )}
      </div>

      {/* 4. Recommendation Snippet */}
      {item.suggestedAction && (
        <div
          className="ah-kcard-rec-box"
          onClick={() => onInspect(item)}
          role="button"
          tabIndex={0}
          aria-label={`Recommended action: ${item.suggestedAction}. Click to inspect.`}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onInspect(item);
            }
          }}
          title="Click to inspect full details"
        >
          <span className="ah-kcard-rec-icon" aria-hidden="true">💡</span>
          <span className="ah-kcard-rec-text">{item.suggestedAction}</span>
        </div>
      )}

      {/* Resolution Notes (if completed) */}
      {item.resolutionNotes && (
        <div className="ah-kcard-resolution-box">
          <span className="ah-kcard-res-label">Resolution:</span> {item.resolutionNotes}
          {item.completedBy && <span className="ah-kcard-res-by"> — {item.completedBy}</span>}
        </div>
      )}

      {/* 5. Footer: Ref Link & Primary CTA */}
      <div className="ah-kcard-footer">
        <div className="ah-kcard-footer-left">
          {item.externalReference?.url ? (
            <a
              href={item.externalReference.url}
              target="_blank"
              rel="noopener noreferrer"
              className="ah-kcard-ref-link"
              onClick={(e) => e.stopPropagation()}
              title={`Open ${item.externalReference.id || 'tool'}`}
            >
              🔗 {item.externalReference.id || 'Link ↗'}
            </a>
          ) : item.externalReference?.id ? (
            <span className="ah-kcard-ref-tag">Ref: {item.externalReference.id}</span>
          ) : null}
        </div>

        <div className="ah-kcard-footer-right">
          <Button
            variant={statusNorm === 'completed' ? 'ghost' : sevNorm === 'critical' ? 'danger' : 'primary'}
            size="sm"
            icon={<span aria-hidden="true">{primary.icon}</span>}
            onClick={(e) => {
              e.stopPropagation();
              runPrimaryAction(item, { onInspect, onNudge, onUpdateStatus });
            }}
          >
            {primary.label}
          </Button>
        </div>
      </div>
    </Card>
  );
}

export default ActionCard;
