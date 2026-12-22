import React, { useEffect, useState } from 'react';
import { apiFetch } from '../services/apiClient.js';
import logger from '../utils/logger.js';
import { Button } from './ui';
import './CreateActionForm.css';

/** Text the owner has selected inside `container`, as a starting title. */
export function selectedTextIn(container) {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || !container?.contains(selection.anchorNode)) return '';
  return selection.toString().replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Small form that turns a chat answer into an action item. Nothing is saved until the owner confirms. */
export default function CreateActionForm({ initialTitle = '', question = '', onClose, onOpenActionHub }) {
  const [title, setTitle] = useState(initialTitle);
  const [ownerId, setOwnerId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [severity, setSeverity] = useState('WARNING');
  const [members, setMembers] = useState([]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch('/admin/team')
      .then((res) => (res.ok ? res.json() : { members: [] }))
      .then((data) => setMembers(data.members || []))
      .catch((err) => logger.warn('Failed to load the team for a new action', { error: err.message }));
  }, []);

  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    const owner = members.find((m) => m.id === ownerId);
    try {
      const res = await apiFetch('/actions', {
        method: 'POST',
        body: JSON.stringify({
          title, severity, source: 'chat',
          dueDate: dueDate || null,
          assigneeName: owner?.displayName || null,
          assigneeEmail: owner?.email || null,
          ...(question ? { description: `From chat: ${question}`.slice(0, 2000) } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
      setSaved(true);
    } catch (err) {
      setError(`Not saved: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  if (saved) {
    return (
      <div className="create-action" role="status">
        <span>Saved: {title}</span>
        <div className="create-action-buttons">
          <Button size="sm" onClick={onOpenActionHub}>Open action items</Button>
          <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="create-action" onSubmit={save} aria-label="Create action">
      <label className="create-action-title">What needs to happen
        <input value={title} onChange={(e) => setTitle(e.target.value)} minLength={3} maxLength={200} required autoFocus
          placeholder="For example: Assign a reviewer to PR 131" />
      </label>
      <label>Owner
        <select value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
          <option value="">No owner yet</option>
          {members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
        </select>
      </label>
      <label>Due date
        <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
      </label>
      <label>Priority
        <select value={severity} onChange={(e) => setSeverity(e.target.value)}>
          <option value="CRITICAL">Critical</option>
          <option value="WARNING">Warning</option>
          <option value="INFO">Info</option>
        </select>
      </label>
      {error && <p className="create-action-error" role="alert">{error}</p>}
      <div className="create-action-buttons">
        <Button type="submit" size="sm" variant="primary" loading={saving} disabled={title.trim().length < 3}>Save action</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}
