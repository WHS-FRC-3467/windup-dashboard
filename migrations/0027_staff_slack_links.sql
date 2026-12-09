-- Which Slack account belongs to which staff member (Google sign-in email), so the dashboard can DM
-- mentors and admins (src/auth/staffSlack.ts). A link is made by the mentor themselves, signing in
-- with Slack while signed in with Google (method 'slack_signin'), or by an admin in Settings
-- (method 'admin'). Without a link, the one roster account with the same email is used.
-- Emails are kept here, in D1 only, never in the public repo.
CREATE TABLE staff_slack_links (
  email         TEXT PRIMARY KEY,   -- lower-case Google sign-in email
  slack_user_id TEXT NOT NULL UNIQUE,
  method        TEXT NOT NULL,      -- 'slack_signin' | 'admin'
  linked_by     TEXT,               -- who made it (the mentor's own email, or the admin's)
  linked_at     INTEGER NOT NULL
);

-- An OAuth state can be tied to the signed-in person who started it (the "Connect Slack" flow),
-- so a callback finished in someone else's browser can't link the wrong accounts.
ALTER TABLE oauth_states ADD COLUMN subject TEXT;
