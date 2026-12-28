-- 010: risks the audit found, each with its evidence, investigation, proposed nudge, decision and outcome.
CREATE TABLE IF NOT EXISTS em_risks (
  id BIGSERIAL PRIMARY KEY,
  risk_key TEXT NOT NULL,
  rule TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_url TEXT,
  title TEXT NOT NULL,
  owner_name TEXT,
  figures JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at TIMESTAMPTZ NOT NULL,
  audit_run_id BIGINT REFERENCES em_audit_runs(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL DEFAULT 'STILL_OPEN',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cleared_at TIMESTAMPTZ,
  finding JSONB,
  workflow_id TEXT,
  channel TEXT,
  draft_message TEXT,
  decision TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  sent_message TEXT,
  nudge_status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One open risk per problem. A problem that clears and comes back is a new risk.
CREATE UNIQUE INDEX IF NOT EXISTS idx_em_risks_open_key ON em_risks(risk_key) WHERE cleared_at IS NULL;
