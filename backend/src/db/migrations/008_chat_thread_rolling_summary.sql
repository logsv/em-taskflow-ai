-- 008: rolling summary of a thread's older turns, and the last message id it covers.
ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS summary TEXT;
ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS summarized_through_id BIGINT;
