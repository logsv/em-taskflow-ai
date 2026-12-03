-- 005: encrypted OAuth credentials per integration (replaces mcp.<provider>.oauth.* rows in user_preferences).
-- Token columns hold ciphertext from src/mcp/oauthCrypto.js, never plain tokens.
CREATE TABLE IF NOT EXISTS integration_credentials (
  provider TEXT PRIMARY KEY,
  auth_type TEXT NOT NULL DEFAULT 'oauth',
  access_token_enc TEXT,
  refresh_token_enc TEXT,
  token_type TEXT,
  scope TEXT,
  expires_at TIMESTAMPTZ,
  account JSONB NOT NULL DEFAULT '{}'::jsonb,
  resources JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'connected',
  last_error TEXT,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_refreshed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One pending authorization request per provider (single owner). `state` is stored as a SHA-256 hash.
CREATE TABLE IF NOT EXISTS oauth_pending_states (
  provider TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL,
  code_verifier_enc TEXT,
  authorization_url TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
