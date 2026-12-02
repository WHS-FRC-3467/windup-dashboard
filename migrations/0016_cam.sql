-- Windup CAM (docs/CAM_PLAN.md): parts, jobs and the team CAM config.
-- File bodies (DXF, G-code, renders) live in the KV namespace CAM_FILES, keyed "part/<id>" and
-- "file/<id>". These tables hold the records and each body's byte count, which is what the
-- size-based cleanup sums (src/apps/cam/store.ts).

-- A DXF part, from a wizard upload, an Onshape import or the Claude connector.
-- sha256: of the DXF bytes, so the same drawing is stored once.
-- body_removed_at: set when cleanup deleted the DXF; the record stays.
CREATE TABLE cam_parts (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  source          TEXT NOT NULL,           -- 'upload' | 'onshape' | 'claude'
  source_ref      TEXT,                    -- Onshape link the part came from, if any
  sha256          TEXT NOT NULL,
  bytes           INTEGER NOT NULL,
  width           REAL,                    -- inches
  height          REAL,
  num_holes       INTEGER,
  num_pockets     INTEGER,
  created_by      TEXT NOT NULL,           -- email
  created_by_name TEXT,
  created_at      INTEGER NOT NULL,
  body_removed_at INTEGER
);
CREATE UNIQUE INDEX idx_cam_parts_sha ON cam_parts (sha256);
CREATE INDEX idx_cam_parts_created ON cam_parts (created_at);

-- One generation run. settings: the JSON request sent to the CAM Worker without the DXF
-- bodies and config, so a job can be regenerated from its stored parts.
CREATE TABLE cam_jobs (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  mode               TEXT NOT NULL,        -- '2d' | '2.5d' | 'tube'
  machine_id         TEXT,
  machine_name       TEXT,
  material           TEXT,
  output_units       TEXT NOT NULL,        -- 'inch' | 'mm'
  split              INTEGER NOT NULL DEFAULT 0,
  skim               INTEGER NOT NULL DEFAULT 0,
  settings           TEXT NOT NULL,        -- JSON
  warnings           TEXT NOT NULL DEFAULT '[]',  -- JSON array of strings
  cycle_time_seconds REAL,
  stock_width        REAL,                 -- inches
  stock_height       REAL,
  source             TEXT NOT NULL,        -- 'web' | 'claude'
  created_by         TEXT NOT NULL,
  created_by_name    TEXT,
  created_at         INTEGER NOT NULL
);
CREATE INDEX idx_cam_jobs_created ON cam_jobs (created_at);

CREATE TABLE cam_job_parts (
  job_id   TEXT NOT NULL REFERENCES cam_jobs(id) ON DELETE CASCADE,
  idx      INTEGER NOT NULL,
  part_id  TEXT NOT NULL REFERENCES cam_parts(id),
  name     TEXT NOT NULL,
  place_x  REAL NOT NULL DEFAULT 0,
  place_y  REAL NOT NULL DEFAULT 0,
  rotation REAL NOT NULL DEFAULT 0,
  mirror   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, idx)
);
CREATE INDEX idx_cam_job_parts_part ON cam_job_parts (part_id);

-- A stored file of a job: a G-code program or a cached render.
-- removed_at: set when cleanup deleted the body; the row stays so history shows "file removed".
CREATE TABLE cam_files (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL REFERENCES cam_jobs(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,             -- 'gcode' | 'render'
  role          TEXT NOT NULL,             -- gcode: 'single' | 'interior' | 'exterior'; render: its cache key
  filename      TEXT NOT NULL,
  content_type  TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  total_lines   INTEGER,
  created_at    INTEGER NOT NULL,
  removed_at    INTEGER,
  drive_file_id TEXT,                      -- set when saved to Google Drive
  drive_saved_at INTEGER
);
CREATE INDEX idx_cam_files_job ON cam_files (job_id);
CREATE INDEX idx_cam_files_live ON cam_files (created_at) WHERE removed_at IS NULL;

-- The team CAM config (PenguinCAM v2 YAML: machines, materials, tabs, skim defaults). One row.
CREATE TABLE cam_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  config_yaml TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
