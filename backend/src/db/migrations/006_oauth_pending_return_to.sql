-- 006: remember where an OAuth connection was started ('admin' or 'chat') so the callback returns there.
ALTER TABLE oauth_pending_states ADD COLUMN IF NOT EXISTS return_to TEXT;
