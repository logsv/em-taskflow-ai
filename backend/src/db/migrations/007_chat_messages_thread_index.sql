-- 007: index the "latest messages of a thread" read that every chat turn makes.
CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_created
  ON chat_messages (thread_id, created_at DESC, id DESC);
