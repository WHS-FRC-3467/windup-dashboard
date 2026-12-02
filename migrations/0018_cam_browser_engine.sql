-- Windup CAM: running the generator in the browser (docs/CAM_PLAN.md, "Browser mode").

-- Where a job's program was computed: 'worker' (the windup-cam service) or 'browser' (the
-- signed-in person's own browser, which then sent it here to be stored).
ALTER TABLE cam_jobs ADD COLUMN engine TEXT NOT NULL DEFAULT 'worker';

-- The team CAM config as the generator read it when it was last saved (machines, materials,
-- export defaults), as JSON. Kept so pages and connector tools can show it without a
-- generator to ask. NULL for configs saved before this column existed.
ALTER TABLE cam_settings ADD COLUMN summary TEXT;
