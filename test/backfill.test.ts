import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeEnv, insertEvent } from "./helpers/d1";

const SQL = readFileSync(join(__dirname, "..", "migrations", "0010_checkin_attending_backfill.sql"), "utf8");

describe("migration 0010: check-ins imply attending (backfill)", () => {
  it("marks checked-in students attending, keeps other answers, skips cancelled events", async () => {
    const env = makeEnv(); // all migrations already applied, so this re-runs 0010 on new data
    const ev = await insertEvent(env);
    const gone = await insertEvent(env, { status: "cancelled" });
    const add = (e: string, u: string, at: number) =>
      env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method) VALUES (?1, ?2, ?3, 'qr')").bind(e, u, at).run();
    const answer = (e: string, u: string, s: string) =>
      env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, 1, 1)").bind(e, u, s).run();
    await add(ev, "U1", 100); // no answer
    await add(ev, "U2", 200);
    await answer(ev, "U2", "not_attending");
    await add(ev, "U3", 300);
    await answer(ev, "U3", "attending");
    await answer(ev, "U4", "not_attending"); // didn't check in
    await add(gone, "U5", 400);

    (env.DB as any).db.exec(SQL);

    const rows = (await env.DB.prepare("SELECT event_id, user_id, status, first_responded_at, responded_at FROM responses ORDER BY event_id = ?1 DESC, user_id").bind(ev).all()).results;
    expect(rows).toEqual([
      { event_id: ev, user_id: "U1", status: "attending", first_responded_at: 100, responded_at: 100 },
      { event_id: ev, user_id: "U2", status: "attending", first_responded_at: 1, responded_at: 200 },
      { event_id: ev, user_id: "U3", status: "attending", first_responded_at: 1, responded_at: 1 },
      { event_id: ev, user_id: "U4", status: "not_attending", first_responded_at: 1, responded_at: 1 },
    ]);
    const log = (await env.DB.prepare("SELECT user_id, action, previous, at, source FROM response_log ORDER BY user_id").all()).results;
    expect(log).toEqual([
      { user_id: "U1", action: "attending", previous: null, at: 100, source: "checkin" },
      { user_id: "U2", action: "attending", previous: "not_attending", at: 200, source: "checkin" },
    ]);
  });
});
