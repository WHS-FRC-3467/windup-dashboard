-- Cached Google Workspace group membership answers for dashboard roles (src/auth/roles.ts).
-- Rows are refreshed after 15 minutes and purged after 7 days.
CREATE TABLE group_member_cache (
  group_email  TEXT NOT NULL,
  member_email TEXT NOT NULL,
  is_member    INTEGER NOT NULL,
  checked_at   INTEGER NOT NULL,
  PRIMARY KEY (group_email, member_email)
);
