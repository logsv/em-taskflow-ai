import React from 'react';
import { EvalGateCard } from './EvalGateCard.jsx';

const FAST_PATH_SLA_MS = 300;
const share = (pct) => (typeof pct === 'number' ? pct / 100 : null);

/** The four evaluation gates, with the date and model of the saved run behind them. */
export function QualityGates({ metrics }) {
  const latency = metrics?.fastPathAvgLatencyMs ?? null;
  const run = metrics?.routingEvaluatedAt
    ? `Evaluated ${new Date(metrics.routingEvaluatedAt).toLocaleDateString()} with ${metrics.routingModel || 'an unknown model'}`
    : 'No saved evaluation. Run npm run evaluate in backend/.';
  return (
    <div className="eval-metrics-grid">
      <EvalGateCard icon="🎯" title="Domain Selection Accuracy" sub={`Target ≥ 90% | ${run}`} value={share(metrics?.domainAccuracyPct)} threshold={0.9} format="pct" />
      <EvalGateCard icon="🎛️" title="Tool Grounded Rate" sub={`Target ≥ 95% | ${run}`} value={share(metrics?.toolGroundedPct)} threshold={0.95} format="pct" />
      <EvalGateCard icon="✨" title="Ragas Faithfulness Score" sub={metrics?.ragasFaithfulness == null ? 'No scored Ragas run saved yet.' : `Evaluated ${metrics.ragasEvaluatedAt}`} value={metrics?.ragasFaithfulness} threshold={0.8} format="dec" />
      <div className="eval-card">
        <div className="eval-card-top">
          <span className="eval-card-icon">⚡</span>
          <span className={`eval-badge ${latency === null ? '' : latency <= FAST_PATH_SLA_MS ? 'badge-pass' : 'badge-fail'}`}>
            {latency === null ? 'NOT RUN' : latency <= FAST_PATH_SLA_MS ? 'PASS (≤300ms)' : 'FAIL (>300ms)'}
          </span>
        </div>
        <div className="eval-card-value">{latency === null ? 'n/a' : `${latency}ms`}</div>
        <div className="eval-card-title">Fast-Path Pre-Router Latency</div>
        <div className="eval-card-sub">{run}</div>
      </div>
    </div>
  );
}
