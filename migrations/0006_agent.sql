CREATE TABLE IF NOT EXISTS agent_settings (
  account_id TEXT PRIMARY KEY,
  encrypted_payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
