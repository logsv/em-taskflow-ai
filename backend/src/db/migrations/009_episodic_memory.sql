-- 009: episodic memory (ADR-014): facts, decisions and commitments the owner stated in past turns.
-- Rows are never deleted by the chat path: an update supersedes a row, a retraction invalidates it.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS chat_memories (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'commitment', 'preference')),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('engineer', 'team', 'repository', 'general')),
  subject_id TEXT,
  content TEXT NOT NULL,
  -- NULL when the embedding service was unavailable; such rows are still found by keyword search.
  embedding vector(768),
  embedding_model TEXT,
  content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  source_thread_id TEXT REFERENCES chat_threads(id) ON DELETE SET NULL,
  source_message_id BIGINT REFERENCES chat_messages(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ,
  superseded_by BIGINT REFERENCES chat_memories(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_memories_embedding
  ON chat_memories USING hnsw (embedding vector_cosine_ops) WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_chat_memories_tsv
  ON chat_memories USING gin (content_tsv) WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_chat_memories_subject
  ON chat_memories (subject_type, subject_id, created_at DESC) WHERE invalidated_at IS NULL;
