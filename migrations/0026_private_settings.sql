-- Single private values that must never reach the public repo and are not part of the config
-- YAML at all (src/slack/testDm.ts: who receives Settings -> "Send test DMs").
CREATE TABLE private_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);
