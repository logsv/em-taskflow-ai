import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../services/apiClient.js';
import { Badge } from './ui/Badge.jsx';
import { Button } from './ui/Button.jsx';
import './MemoryPanel.css';

const PAGE_SIZE = 50;
const KINDS = ['fact', 'decision', 'commitment', 'preference'];
const STATUS_OPTIONS = [
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Superseded / retracted' },
  { value: 'all', label: 'All' },
];
const SUBJECT_OPTIONS = [
  { value: '', label: 'Any subject' },
  { value: 'engineer', label: 'Engineers' },
  { value: 'team', label: 'Teams' },
  { value: 'repository', label: 'Repositories' },
  { value: 'general', label: 'General' },
];

async function readJson(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || body.message || `Request failed (${res.status})`);
  return body;
}

/** Text for a memory's subject column. */
export function subjectLabel(memory) {
  if (memory.subjectType === 'general' || !memory.subjectId) return 'General';
  return `${memory.subjectType} · ${memory.subjectId}`;
}

/** Text for a memory's state column: active, or when and why it stopped counting. */
export function stateLabel(memory) {
  if (!memory.invalidatedAt) return 'Active';
  const day = String(memory.invalidatedAt).slice(0, 10);
  return memory.supersededBy ? `Superseded by #${memory.supersededBy} (${day})` : `Retracted (${day})`;
}

/**
 * Admin → Operations → Chat Memory: what the assistant remembers across conversations
 * (ADR-014). The owner can correct or delete any memory and run retention and re-embedding now.
 */
export default function MemoryPanel() {
  const [filters, setFilters] = useState({ status: 'active', subjectType: '', q: '' });
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(null); // { id, content, kind }
  const [busyId, setBusyId] = useState(null);
  const [maintaining, setMaintaining] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ status: filters.status, limit: String(PAGE_SIZE), offset: String(offset) });
      if (filters.subjectType) params.set('subjectType', filters.subjectType);
      if (filters.q.trim()) params.set('q', filters.q.trim());
      setData(await readJson(await apiFetch(`/admin/memories?${params}`)));
    } catch (err) {
      setError(`Could not load memories: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [filters, offset]);

  useEffect(() => {
    load();
  }, [load]);

  const setFilter = (key, value) => {
    setOffset(0);
    setFilters((f) => ({ ...f, [key]: value }));
  };

  const saveEdit = async () => {
    setBusyId(editing.id);
    setError('');
    try {
      const body = await readJson(await apiFetch(`/admin/memories/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ content: editing.content, kind: editing.kind }),
      }));
      setNotice(body.embedded ? 'Memory updated.' : 'Memory updated. The embedding service is unavailable, so it is found by keywords until maintenance re-embeds it.');
      setEditing(null);
      await load();
    } catch (err) {
      setError(`Could not save: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (memory) => {
    if (!window.confirm(`Delete this memory and its earlier versions? This cannot be undone.\n\n"${memory.content}"`)) return;
    setBusyId(memory.id);
    setError('');
    try {
      const body = await readJson(await apiFetch(`/admin/memories/${memory.id}`, { method: 'DELETE' }));
      setNotice(`Deleted ${body.deletedIds.length} row${body.deletedIds.length === 1 ? '' : 's'}.`);
      await load();
    } catch (err) {
      setError(`Could not delete: ${err.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const runMaintenance = async () => {
    setMaintaining(true);
    setError('');
    try {
      const body = await readJson(await apiFetch('/admin/memories/maintenance', { method: 'POST' }));
      const purged = `Retention deleted ${body.purged.expired} expired and ${body.purged.history} old versions.`;
      const embedding = body.embedding?.error
        ? ` Re-embedding failed: ${body.embedding.error}.`
        : ` Re-embedded ${body.embedding.reembedded} (${body.embedding.remaining} left).`;
      setNotice(purged + embedding);
      await load();
    } catch (err) {
      setError(`Maintenance failed: ${err.message}`);
    } finally {
      setMaintaining(false);
    }
  };

  const memories = data?.memories || [];
  const total = data?.total || 0;
  const stats = data?.stats;

  return (
    <section className="admin-section memory-panel">
      <div className="section-header">
        <div>
          <h2>🧠 Chat Memory</h2>
          <p className="section-subdesc">
            What the assistant remembers from earlier conversations. Figures are never stored; live data always wins.
          </p>
        </div>
        <Button variant="secondary" size="sm" loading={maintaining} onClick={runMaintenance}>
          Run retention &amp; re-embedding
        </Button>
      </div>

      {stats && (
        <div className="memory-stats" data-testid="memory-stats">
          <Badge variant="info">{stats.active} active</Badge>
          <Badge variant="neutral">{stats.inactive} superseded / retracted</Badge>
          <Badge variant={stats.needsEmbedding > 0 ? 'warning' : 'success'}>
            {stats.needsEmbedding > 0 ? `${stats.needsEmbedding} need embedding (${stats.embeddingModel})` : `All embedded (${stats.embeddingModel})`}
          </Badge>
          {data?.retention && (
            <span className="memory-retention">
              Kept {data.retention.retentionDays} days; old versions kept {data.retention.historyDays} days.
            </span>
          )}
        </div>
      )}

      <div className="memory-filters">
        <select aria-label="Status" value={filters.status} onChange={(e) => setFilter('status', e.target.value)}>
          {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <select aria-label="Subject" value={filters.subjectType} onChange={(e) => setFilter('subjectType', e.target.value)}>
          {SUBJECT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <input
          type="search"
          aria-label="Search memories"
          placeholder="Search text or subject"
          value={filters.q}
          onChange={(e) => setFilter('q', e.target.value)}
        />
      </div>

      {error && <div className="memory-message memory-error" role="alert">{error}</div>}
      {notice && !error && <div className="memory-message memory-notice" role="status">{notice}</div>}

      {!loading && !error && memories.length === 0 && (
        <p className="memory-empty">No memories match. The assistant stores one when you state a fact or decision in chat.</p>
      )}

      {memories.length > 0 && (
        <table className="memory-table">
          <thead>
            <tr>
              <th>Memory</th>
              <th>Kind</th>
              <th>Subject</th>
              <th>Saved</th>
              <th>State</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {memories.map((m) => {
              const isEditing = editing?.id === m.id;
              return (
                <tr key={m.id} data-testid={`memory-${m.id}`}>
                  <td className="memory-content">
                    {isEditing ? (
                      <textarea
                        aria-label="Memory text"
                        maxLength={300}
                        value={editing.content}
                        onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                      />
                    ) : (
                      <>
                        {m.content}
                        {!m.embeddingModel && !m.invalidatedAt && <span className="memory-hint"> · keywords only</span>}
                      </>
                    )}
                  </td>
                  <td>
                    {isEditing ? (
                      <select aria-label="Kind" value={editing.kind} onChange={(e) => setEditing({ ...editing, kind: e.target.value })}>
                        {KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                      </select>
                    ) : m.kind}
                  </td>
                  <td>{subjectLabel(m)}</td>
                  <td>{String(m.createdAt).slice(0, 10)}</td>
                  <td>{stateLabel(m)}</td>
                  <td className="memory-actions">
                    {isEditing ? (
                      <>
                        <Button size="sm" variant="primary" loading={busyId === m.id} disabled={!editing.content.trim()} onClick={saveEdit}>Save</Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                      </>
                    ) : (
                      <>
                        {!m.invalidatedAt && (
                          <Button size="sm" variant="ghost" onClick={() => setEditing({ id: m.id, content: m.content, kind: m.kind })}>Edit</Button>
                        )}
                        <Button size="sm" variant="danger" loading={busyId === m.id} onClick={() => remove(m)}>Delete</Button>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {total > PAGE_SIZE && (
        <div className="memory-pager">
          <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
          <span>{offset + 1}–{Math.min(offset + PAGE_SIZE, total)} of {total}</span>
          <Button size="sm" variant="ghost" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</Button>
        </div>
      )}
    </section>
  );
}
