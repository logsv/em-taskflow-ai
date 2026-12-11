import React, { useState } from 'react';
import { SystemStatusDrawer } from './drawers/SystemStatusDrawer.jsx';
import { Dropdown } from './ui/Dropdown.jsx';
import { Button } from './ui/Button.jsx';
import './adminTokens.css';
import './AdminShell.css';

/**
 * Header status from real checks only: whether the API answered, and how many of the services
 * the backend probes are up. No agent counts or fixed "healthy".
 */
export function healthPill(systemStatus) {
  if (!systemStatus) return { ok: false, label: 'Checking…' };
  if (systemStatus.status !== 'online') return { ok: false, label: 'API not responding' };
  const probed = Object.values(systemStatus.services || {}).filter((svc) => svc?.status === 'online' || svc?.status === 'offline');
  if (probed.length === 0) return { ok: true, label: 'API online' };
  const up = probed.filter((svc) => svc.status === 'online').length;
  return { ok: up === probed.length, label: `${up} of ${probed.length} services up` };
}

export function AdminShell({
  activeTab = 'overview',
  activeSubTab = null,
  onTabChange,
  onSubTabChange,
  onBackToChat,
  systemStatus,
  doraMetrics,
  adminSettings,
  documentsCount = 0,
  teamCount = 0,
  serviceCatalogCount = 0,
  onTestAllConnections,
  isTestingConnections = false,
  connTestStatus = {},
  onSaveSettings,
  onResetSettings,
  onManualSync,
  onRunDeepBenchmark,
  onOpenActionHub,
  children,
}) {
  const [statusDrawerOpen, setStatusDrawerOpen] = useState(false);

  // Derive system health status
  // Healthy = the API answered and its database is up. (DORA scores are not system health.)
  const pill = healthPill(systemStatus);
  // Evaluation tooling is a developer feature (ENABLE_DEV_EVAL_ROUTES on the backend).
  const showQuality = !!systemStatus?.features?.devEvalRoutes;

  // Resolve main tab ID for nav highlighting
  const currentMainTab =
    activeTab === 'integrations'
      ? 'integrations'
      : activeTab === 'team' || activeTab === 'people'
      ? 'people'
      : activeTab === 'settings' || activeTab === 'models' || activeTab === 'tools' || activeTab === 'ai-platform'
      ? 'ai-platform'
      : activeTab === 'services' || activeTab === 'storage' || activeTab === 'operations'
      ? 'operations'
      : activeTab === 'evaluation' || activeTab === 'quality'
      ? 'quality'
      : 'overview';

  // Resolve subtab for nested sections
  const currentSubTab =
    activeSubTab ||
    (activeTab === 'tools' ? 'tools' : activeTab === 'storage' ? 'storage' : activeTab === 'services' ? 'services' : 'models');

  const mainNavTabs = [
    { id: 'integrations', label: 'Integrations', icon: '🔌' },
    { id: 'overview', label: 'Team metrics', icon: '📊' },
    { id: 'people', label: 'People', icon: '👥', badge: teamCount ? String(teamCount) : null },
    { id: 'ai-platform', label: 'AI Platform', icon: '🤖' },
    { id: 'operations', label: 'Operations', icon: '🚀', badge: serviceCatalogCount ? `${serviceCatalogCount} Services` : null },
    ...(showQuality ? [{ id: 'quality', label: 'Quality', icon: '🧪' }] : []),
  ];

  const quickActionItems = [
    { header: 'Quick Admin Actions' },
    {
      label: 'Test All Connections',
      icon: '⚡',
      onClick: onTestAllConnections,
    },
    {
      label: 'Save & Apply Settings',
      icon: '💾',
      onClick: onSaveSettings,
    },
    {
      label: 'Re-sync .env Defaults',
      icon: '🔄',
      onClick: onResetSettings,
    },
    { divider: true },
    {
      label: 'Sync GitHub Cache Now',
      icon: '🐙',
      onClick: onManualSync,
    },
    {
      label: 'Run Deep Eval Benchmark',
      icon: '🌙',
      onClick: onRunDeepBenchmark,
    },
    { divider: true },
    {
      label: 'Langfuse Dashboard ↗',
      icon: '📊',
      href: 'http://127.0.0.1:3001',
    },
    {
      label: 'Temporal Workflows ↗',
      icon: '⏳',
      href: 'http://127.0.0.1:8233',
    },
    {
      label: 'Adminer Postgres ↗',
      icon: '🗄️',
      href: 'http://127.0.0.1:8080/',
    },
    { divider: true },
    {
      label: 'Switch to Copilot Chat',
      icon: '💬',
      onClick: onBackToChat,
      danger: true,
    },
  ];

  return (
    <div className="admin-shell">
      {/* 🔝 Global Top Bar */}
      <header className="admin-shell-topbar">
        <div className="admin-shell-brand">
          <div className="admin-shell-logo-text">
            <h1>⚙️ EM TaskFlow AI</h1>
            <span className="admin-shell-badge">Admin</span>
          </div>
        </div>

        <div className="admin-shell-header-right">
          {/* Compact System Health Pill */}
          <button
            type="button"
            className="admin-health-pill-btn"
            onClick={() => setStatusDrawerOpen(true)}
            title="System status details"
          >
            <span
              className={`health-pill-dot ${pill.ok ? 'health-pill-dot-healthy' : 'health-pill-dot-warning'}`}
            />
            <span>{pill.label}</span>
          </button>

          {/* Quick Actions Dropdown */}
          <Dropdown
            trigger={
              <button type="button" className="admin-icon-btn" title="Quick Admin Actions">
                ⋮
              </button>
            }
            items={quickActionItems}
            align="right"
          />

          {/* Back to Chat CTA */}
          <Button
            variant="secondary"
            size="sm"
            icon="💬"
            onClick={onBackToChat}
            title="Return to Copilot Chat view"
          >
            Back to Chat
          </Button>
        </div>
      </header>

      {/* 🧭 Global Primary Navigation */}
      <nav className="admin-shell-navbar" role="tablist">
        <div className="admin-nav-group">
          {mainNavTabs.map((tab) => {
            const isActive = currentMainTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={`admin-nav-link ${isActive ? 'active' : ''}`}
                onClick={() => onTabChange(tab.id)}
              >
                <span>{tab.icon}</span>
                <span>{tab.label}</span>
                {tab.badge && <span className="admin-nav-link-badge">{tab.badge}</span>}
              </button>
            );
          })}
        </div>
      </nav>

      {/* 📂 Sub-Navigation Bar (Progressive Sub-Tabs for AI Platform and Operations) */}
      {currentMainTab === 'ai-platform' && (
        <div className="admin-subnav-bar">
          <button
            type="button"
            className={`admin-subnav-pill ${currentSubTab === 'models' || activeTab === 'settings' ? 'active' : ''}`}
            onClick={() => onSubTabChange ? onSubTabChange('models') : onTabChange('settings')}
          >
            🤖 Inference Models
          </button>
          <button
            type="button"
            className={`admin-subnav-pill ${currentSubTab === 'tools' ? 'active' : ''}`}
            onClick={() => onSubTabChange ? onSubTabChange('tools') : onTabChange('tools')}
          >
            🛠️ Tools & MCP Integrations
          </button>
        </div>
      )}

      {currentMainTab === 'operations' && (
        <div className="admin-subnav-bar">
          <button
            type="button"
            className={`admin-subnav-pill ${activeTab === 'services' || currentSubTab === 'services' ? 'active' : ''}`}
            onClick={() => onSubTabChange ? onSubTabChange('services') : onTabChange('services')}
          >
            🚀 Service Catalog{serviceCatalogCount ? ` (${serviceCatalogCount})` : ''}
          </button>
          <button
            type="button"
            className={`admin-subnav-pill ${activeTab === 'storage' || currentSubTab === 'storage' ? 'active' : ''}`}
            onClick={() => onSubTabChange ? onSubTabChange('storage') : onTabChange('storage')}
          >
            🗄️ Storage & RAG Management
          </button>
        </div>
      )}

      {/* 📄 Main Content Body */}
      <main className="admin-shell-main">
        {children}
      </main>

      {/* ⚡ Slide-Out System Diagnostics Drawer */}
      <SystemStatusDrawer
        isOpen={statusDrawerOpen}
        onClose={() => setStatusDrawerOpen(false)}
        systemStatus={systemStatus}
        doraMetrics={doraMetrics}
        adminSettings={adminSettings}
        documentsCount={documentsCount}
        onTestAllConnections={onTestAllConnections}
        isTestingConnections={isTestingConnections}
        connTestStatus={connTestStatus}
        onOpenActionHub={onOpenActionHub}
      />
    </div>
  );
}

export default AdminShell;
