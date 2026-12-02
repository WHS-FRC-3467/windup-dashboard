-- Windup CAM: each staff member's Onshape connection (docs/CAM_PLAN.md).
-- The tokens are encrypted with a key derived from SESSION_SECRET (src/apps/cam/onshape.ts),
-- so a copy of this table alone cannot be used to reach anyone's Onshape account.
CREATE TABLE cam_onshape_tokens (
  email        TEXT PRIMARY KEY,
  access_enc   TEXT NOT NULL,     -- base64url(iv || AES-GCM ciphertext)
  refresh_enc  TEXT,
  expires_at   INTEGER NOT NULL,  -- ms; when the access token stops working
  connected_at INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
