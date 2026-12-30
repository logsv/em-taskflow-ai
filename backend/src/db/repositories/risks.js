/**
 * Risks found by the audit, with their investigation, proposed nudge, decision and outcome.
 * Methods are mixed into DatabaseService (src/db/postgres.js); `this` is the service. They throw
 * when the database fails: the Temporal activity that called them is then retried.
 */
import { mapRiskRow } from '../rowMappers.js';

export class RiskRepository {
  async queryRisks(sql, values = []) {
    await this.ensureInitialized();
    return (await this.pool.query(sql, values)).rows.map(mapRiskRow);
  }

  /** Save a risk found in a live read. The same open problem keeps its row and gets the new figures. */
  async saveFoundRisk(risk, auditRunId = null) {
    const [saved] = await this.queryRisks(`
      INSERT INTO em_risks (risk_key, rule, record_id, record_url, title, owner_name, figures, read_at, audit_run_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (risk_key) WHERE cleared_at IS NULL DO UPDATE SET
        title = EXCLUDED.title, owner_name = EXCLUDED.owner_name, figures = EXCLUDED.figures,
        read_at = EXCLUDED.read_at, outcome = 'STILL_OPEN', checked_at = NOW()
      RETURNING *`,
    [risk.riskKey, risk.rule, risk.recordId, risk.recordUrl, risk.title, risk.ownerName, JSON.stringify(risk.figures), risk.readAt, auditRunId]);
    return saved;
  }

  async getRisk(id) {
    return (await this.queryRisks('SELECT * FROM em_risks WHERE id = $1', [id]))[0] || null;
  }

  async listOpenRisks() {
    return this.queryRisks('SELECT * FROM em_risks WHERE cleared_at IS NULL ORDER BY id');
  }

  /** Every open risk and the last cleared ones, newest first. */
  async listRisks({ clearedLimit = 50 } = {}) {
    return this.queryRisks(`
      SELECT * FROM em_risks
      WHERE cleared_at IS NULL OR id IN (SELECT id FROM em_risks WHERE cleared_at IS NOT NULL ORDER BY cleared_at DESC LIMIT $1)
      ORDER BY id DESC`, [clearedLimit]);
  }

  /** @param {'CLEARED'|'NOT_CHECKED'} outcome NOT_CHECKED leaves the risk open */
  async setRiskOutcome(id, outcome) {
    await this.queryRisks(`
      UPDATE em_risks SET outcome = $2, checked_at = NOW(), cleared_at = CASE WHEN $2 = 'CLEARED' THEN NOW() END
      WHERE id = $1 AND cleared_at IS NULL RETURNING *`, [id, outcome]);
  }

  async saveRiskFinding(id, finding) {
    await this.queryRisks('UPDATE em_risks SET finding = $2 WHERE id = $1 RETURNING *', [id, JSON.stringify(finding)]);
  }

  async saveRiskProposal(id, { workflowId, channel, draftMessage }) {
    await this.queryRisks('UPDATE em_risks SET workflow_id = $2, channel = $3, draft_message = $4 WHERE id = $1 RETURNING *', [id, workflowId, channel, draftMessage]);
  }

  /** @param {{ decision: 'APPROVED'|'EDITED'|'REJECTED'|'EXPIRED', decidedBy?: string, channel?: string, sentMessage?: string, nudgeStatus: string }} result */
  async saveRiskDecision(id, { decision, decidedBy = null, channel = null, sentMessage = null, nudgeStatus }) {
    await this.queryRisks(`
      UPDATE em_risks SET decision = $2, decided_by = $3, decided_at = NOW(), channel = COALESCE($4, channel), sent_message = $5, nudge_status = $6
      WHERE id = $1 RETURNING *`, [id, decision, decidedBy, channel, sentMessage, nudgeStatus]);
  }
}
