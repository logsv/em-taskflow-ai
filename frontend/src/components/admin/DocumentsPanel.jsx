import React, { useRef, useState } from 'react';
import { apiFetch } from '../../services/apiClient.js';
import logger from '../../utils/logger.js';
import { Button, Card, EmptyState, SectionHeader } from '../ui';
import sampleHandbook from '../../samples/sample-engineering-handbook.md?raw';
import './DocumentsPanel.css';

const ACCEPT = '.pdf,.md,.markdown,.txt,.csv,.tsv,.json,.docx,.png,.jpg,.jpeg,.webp';
const SAMPLE_NAME = 'sample-engineering-handbook.md';
const POLL_MS = 1500;
const MAX_POLLS = 120; // 3 minutes; a long scanned PDF is slow on a local model

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Follow a background upload to its real end: 'added', 'working' (still running), or an error. */
async function waitForUpload(workflowId, pollMs) {
  for (let i = 0; i < MAX_POLLS; i += 1) {
    await wait(pollMs);
    const res = await apiFetch(`/rag/workflows/${encodeURIComponent(workflowId)}`);
    if (!res.ok) continue; // one missed check is not a failed upload
    const { status, error } = await res.json();
    if (status === 'COMPLETED') return 'added';
    // UNKNOWN: the server could not ask Temporal this time, which is also only a missed check.
    if (!['RUNNING', 'PENDING', 'UNKNOWN'].includes(status)) throw new Error(error || `the upload ended as ${status}`);
  }
  return 'working';
}

/** Documents that chat can search: add, view, delete. */
export default function DocumentsPanel({ documents, loading, error, onRefresh, onView, onDelete, pollMs = POLL_MS }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const inputRef = useRef(null);

  const upload = async (file) => {
    if (!file) return;
    setBusy(true);
    setMessage({ text: `Adding "${file.name}"…` });
    try {
      const body = new FormData();
      body.append('file', file);
      const res = await apiFetch('/rag/upload', { method: 'POST', body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.details || data.error || `the server answered ${res.status}`);
      const outcome = data.workflowId ? await waitForUpload(data.workflowId, pollMs) : 'added';
      setMessage({
        text: outcome === 'added'
          ? `"${file.name}" was added. You can ask about it in chat.`
          : `"${file.name}" is still being processed. Refresh the list in a few minutes.`,
      });
      await onRefresh();
    } catch (err) {
      logger.warn('Document upload failed', { error: err.message });
      setMessage({ text: `"${file.name}" was not added: ${err.message}`, failed: true });
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const uploadSample = () => upload(new File([sampleHandbook], SAMPLE_NAME, { type: 'text/markdown' }));

  return (
    <section className="documents-panel">
      <SectionHeader
        title="Documents"
        count={error ? undefined : documents.length}
        actions={(
          <>
            <Button size="sm" onClick={onRefresh} disabled={loading}>Refresh</Button>
            <Button size="sm" variant="primary" onClick={() => inputRef.current?.click()} loading={busy} disabled={busy}>Add document</Button>
          </>
        )}
      />
      <p className="documents-note">Chat answers questions from these documents and shows the passages it used. They stay on this computer. Supported: PDF, Word, Markdown, text, CSV and images.</p>
      <input ref={inputRef} type="file" accept={ACCEPT} hidden aria-label="Choose a document" onChange={(e) => upload(e.target.files?.[0])} />
      {message && <p className={`documents-message ${message.failed ? 'failed' : ''}`} role={message.failed ? 'alert' : 'status'}>{message.text}</p>}
      {error && <p className="documents-message failed" role="alert">The documents could not be read: {error}</p>}
      {!error && !loading && documents.length === 0 && (
        <EmptyState
          title="No documents yet"
          description={'Add a handbook, policy or runbook. Or add the sample handbook and ask "How fast must on-call acknowledge a page?"'}
          action={<Button onClick={uploadSample} disabled={busy}>Add the sample handbook</Button>}
        />
      )}
      {documents.length > 0 && (
        <Card>
          <ul className="documents-list">
            {documents.map((doc) => (
              <li key={doc.id || doc.filename}>
                <span className="documents-name">{doc.filename}</span>
                <span className="documents-parts">{doc.chunkCount} {doc.chunkCount === 1 ? 'passage' : 'passages'}</span>
                <Button size="sm" variant="ghost" onClick={() => onView(doc.filename)} ariaLabel={`View ${doc.filename}`}>View</Button>
                <Button size="sm" variant="danger" onClick={(e) => onDelete(e, doc.filename)} ariaLabel={`Delete ${doc.filename}`}>Delete</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
