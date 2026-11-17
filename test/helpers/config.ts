import { parseConfigYaml, type AppConfig } from "../../src/config/schema";

/** A valid test config. Times are America/New_York. */
export const TEST_CONFIG_YAML = `
timezone: America/New_York
calendars: [cal@test]
access:
  admins: [admin@team3467.org]
  viewers: [viewer@team3467.org]
roster:
  default_usergroups: [S_STUDENTS]
  exclude_slack_users: [U_EXCLUDED]
slips:
  drive_parent_folder: PARENT_FOLDER
event_types:
  - id: competition
    match: { title_contains: [competition, district] }
    channel: C0COMPETE
    audience: { usergroups: [S_STUDENTS, S_TRAVEL] }
    publish: { mode: lead_time, lead: 21d, at: "09:00" }
    reminders: [{ before: 7d }]
    response_lock: { before_start: 3d }
    permission_slip: { required: true, deadline_before: 7d, reminders: [{ before: 3d }] }
    checkin: { enabled: true, opens_before: 60m, late_after: 30m }
  - id: meeting
    match: { title_contains: [meeting] }
    channel: C0MEETING
    publish: { mode: weekly, day: sunday, at: "18:00", horizon: 7d }
    reminders: [{ before: 24h }]
    response_lock: { before_start: 0m }
    checkin: { enabled: true, opens_before: 30m, late_after: 10m }
`;

export function testConfig(): AppConfig {
  const r = parseConfigYaml(TEST_CONFIG_YAML);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

/** Store the test config as the active config in the test DB (so getConfig(env) returns it). */
export async function seedConfig(env: any, yaml = TEST_CONFIG_YAML): Promise<void> {
  // repo_hash is set to the real bundled hash so load.ts doesn't replace it with config/config.yaml.
  const { sha256Hex } = await import("../../src/lib/crypto");
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const bundled = readFileSync(join(__dirname, "..", "..", "config", "config.yaml"), "utf8");
  await env.DB.prepare(
    "INSERT OR REPLACE INTO config (id, yaml, version, repo_hash, updated_by, updated_at) VALUES (1, ?1, 1, ?2, 'test', ?3)",
  )
    .bind(yaml, await sha256Hex(bundled), Date.now())
    .run();
  // Start the private people store fresh, so the lists come from this YAML only.
  await env.DB.prepare("DELETE FROM private_people").run();
  const { clearConfigCache } = await import("../../src/config/load");
  clearConfigCache();
}
