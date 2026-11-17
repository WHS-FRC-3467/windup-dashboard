-- Dashboard access lists and transport coordinators (email addresses).
-- They live here instead of config/config.yaml because that file is committed to a public
-- GitHub repo. One row; `people` is JSON: {"admins":[...],"viewers":[...],"coordinators":[...]}.
-- The Worker fills it on first load from the lists in the active config (src/config/load.ts).
CREATE TABLE private_people (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  people     TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL
);
