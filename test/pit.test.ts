/** Windup Pit's online half (src/apps/pit, docs/PIT_PLAN.md). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { app } from "../src/index";
import { CALL_AGAIN_MS, callToPit } from "../src/apps/pit/ops";
import { parseConfigYaml } from "../src/config/schema";
import { currentShifts, syncResponseSchema, type PitStatus } from "../pit/shared/online";
import { at, byDay, clock, shiftTimes } from "../dashboard/src/apps/pit/logic";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const HOUR = 3_600_000;
const yaml = (pit = "", on = true) => `${TEST_CONFIG_YAML}\nhub: { apps: { pit: { enabled: ${on} } } }\n${pit}`;
const CALLS = "pit: { send_messages: true, channel: C0PIT }";

const status: PitStatus = {
  at: 1, robot: { tone: "good", text: "Ready" }, nextMatch: null, checklist: { label: "Practice", done: 1, total: 2 },
  battery: { inRobot: "Battery 1", next: null }, pitTest: null, loans: { out: 0, needed: 0 }, checklistItems: "Bumpers",
};

describe("Windup Pit", () => {
  let env: any;
  let slack: { url: string; body: any }[];
  let slackOk = true;

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, yaml());
    slack = [];
    slackOk = true;
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      slack.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json(slackOk ? { ok: true, ts: "1", channel: "C0PIT" } : { ok: false, error: "not_in_channel" });
    });
    const people: [string, string, string[]][] = [
      ["U1", "Avery Chen", ["S_STUDENTS"]], ["U2", "Jordan Patel", ["S_STUDENTS"]], ["U3", "Jordan Price", ["S_STUDENTS"]],
      ["U4", "Sam Rivera", []], ["U_EXCLUDED", "Left Out", ["S_STUDENTS"]],
    ];
    for (const [id, name, groups] of people) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?2, ?2, ?3, 0, 0, 1)").bind(id, name, `${id}@private.example`).run();
      for (const g of groups) await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES (?1, ?2)").bind(g, id).run();
    }
    const session = (id: string, kind: string, subject: string) =>
      env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, 'N', ?4, ?5)").bind(id, kind, subject, Date.now(), Date.now() + 100 * 86_400_000).run();
    await session("admin", "google", ADMIN);
    await session("mentor", "google", VIEWER);
    await session("student", "slack", "U1");
  });
  afterEach(() => vi.unstubAllGlobals());

  const COOKIE: Record<string, string> = { admin: "att_dash=admin", mentor: "att_dash=mentor", student: "att_student=student" };
  const call = async (who: string | null, method: string, path: string, body?: unknown, key?: string) => {
    const res = await app.request(
      `https://ww.test/api/pit${path}`,
      { method, headers: { ...(who ? { cookie: COOKIE[who] } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const newKey = async () => (await call("admin", "POST", "/devices", { name: "Pit computer" })).body as { key: string; device: { id: string } };
  const shift = (startAt: number, userIds: string[], over = {}) => call("admin", "POST", "/shifts", { startAt, endAt: startAt + 2 * HOUR, userIds, ...over });

  it("is off, and sends nothing, until an admin turns each on", async () => {
    const plain = parseConfigYaml(TEST_CONFIG_YAML);
    expect(plain.ok && plain.config.pit).toEqual({ send_messages: false, usergroups: [] });
    const { key } = await newKey();
    expect((await call(null, "POST", "/device/call", { userId: "U1" }, key)).body.error).toBe("calls_off");
    await seedConfig(env, yaml("pit: { send_messages: true }")); // no channel picked
    expect((await call(null, "POST", "/device/call", { userId: "U1" }, key)).body.error).toBe("calls_off");
    await seedConfig(env, yaml("pit: { channel: C0PIT }"));
    expect((await call(null, "POST", "/device/call", { userId: "U1" }, key)).body.error).toBe("calls_off");
    expect(slack).toEqual([]);
    await seedConfig(env, yaml(CALLS, false));
    expect((await call(null, "POST", "/device/sync", { status }, key)).status).toBe(404);
    expect((await call("admin", "GET", "/overview")).status).toBe(404);
  });

  it("lets each kind of person do only their part", async () => {
    const s = (await shift(Date.now() + HOUR, ["U1", "U2"])).body;
    const adminOnly: [string, string, unknown?][] = [
      ["GET", "/people"], ["GET", "/setup"], ["POST", "/shifts", { startAt: 1, endAt: 2, userIds: [] }], ["PUT", `/shifts/${s.id}`, { startAt: 1, endAt: 2, userIds: [] }],
      ["DELETE", `/shifts/${s.id}`], ["PUT", "/checklist", { source: "x" }], ["POST", "/devices", { name: "x" }], ["DELETE", "/devices/x"],
    ];
    for (const [m, p, b] of adminOnly) {
      expect([p, (await call("mentor", m, p, b)).status]).toEqual([p, 403]);
      expect([p, (await call("student", m, p, b)).status]).toEqual([p, 401]);
    }
    expect((await call("mentor", "GET", "/overview")).status).toBe(200);
    expect((await call("student", "GET", "/overview")).status).toBe(401);
    // A student sees their own shifts, and not who else is on them.
    const mine = await call("student", "GET", "/my");
    expect(mine.body).toEqual([{ id: s.id, label: "", startAt: s.startAt, endAt: s.endAt }]);
    // The pit computer's key opens nothing but its own two calls.
    const { key } = await newKey();
    expect((await call(null, "GET", "/overview", undefined, key)).status).toBe(401);
    expect((await call(null, "GET", "/my", undefined, key)).status).toBe(401);
  });

  it("saves, changes and deletes shifts, and checks them", async () => {
    const start = Date.now() + HOUR;
    const made = (await shift(start, ["U2", "U1", "U1"], { label: " Mechanical " })).body;
    expect(made).toMatchObject({ label: "Mechanical", startAt: start, people: [{ name: "Avery Chen" }, { name: "Jordan Patel" }] });
    const put = (body: object) => call("admin", "PUT", `/shifts/${made.id}`, { startAt: start, endAt: start + HOUR, userIds: ["U1"], ...body });
    expect((await put({})).body.people.map((p: any) => p.userId)).toEqual(["U1"]);
    expect((await put({ endAt: start })).body.error).toBe("bad_time");
    expect((await put({ endAt: start + 25 * HOUR })).body.error).toBe("bad_time");
    expect((await put({ userIds: ["U4"] })).body.error).toBe("unknown_person"); // not in the group
    // Someone who has left the group can stay on a shift they already had.
    await env.DB.prepare("DELETE FROM usergroup_members WHERE user_id = 'U1'").run();
    expect((await put({ label: "x" })).status).toBe(200);
    expect((await call("mentor", "GET", `/shifts?from=${start - HOUR}&to=${start + HOUR}`)).body).toHaveLength(1);
    expect((await call("mentor", "GET", `/shifts?from=${start + 2 * HOUR}&to=${start + 3 * HOUR}`)).body).toEqual([]);
    expect((await call("admin", "DELETE", `/shifts/${made.id}`)).status).toBe(200);
    expect((await call("admin", "DELETE", `/shifts/${made.id}`)).status).toBe(404);
    expect((await env.DB.prepare("SELECT COUNT(*) n FROM pit_shift_people").first()).n).toBe(0);
  });

  it("swaps the pit's summary for shifts, people and the checklist", async () => {
    const { key, device } = await newKey();
    const now = Date.now();
    await shift(now - HOUR, ["U1", "U2"]);
    await shift(now + 9 * 24 * HOUR, ["U1"]); // too far off to send
    const first = await call(null, "POST", "/device/sync", { status }, key);
    expect(syncResponseSchema.parse(first.body)).toEqual(first.body);
    expect(first.body).toMatchObject({ checklist: null, callsOn: false });
    expect(first.body.shifts).toHaveLength(1);
    // First name and last initial, unless two people would look the same. No emails.
    expect(first.body.people).toEqual([{ id: "U1", name: "Avery C." }, { id: "U2", name: "Jordan Patel" }, { id: "U3", name: "Jordan Price" }]);
    expect(first.body.shifts[0].people.map((p: any) => p.name)).toEqual(["Avery C.", "Jordan Patel"]);
    expect(JSON.stringify(first.body)).not.toContain("private.example");

    const o = (await call("mentor", "GET", "/overview")).body;
    expect(o.status).toEqual(status);
    expect(o.seenAt).toBeGreaterThanOrEqual(now);
    expect((await call("admin", "GET", "/setup")).body).toMatchObject({ checklist: null, pitChecklist: "Bumpers", devices: [{ id: device.id, name: "Pit computer" }] });

    expect((await call("admin", "PUT", "/checklist", { source: "Heading:\n\n" })).body.error).toBe("empty");
    await call("admin", "PUT", "/checklist", { source: "Mechanical:\r\nBumpers on\r\n" });
    expect((await call(null, "POST", "/device/sync", { status }, key)).body.checklist).toBe("Mechanical:\nBumpers on");
    expect((await call(null, "POST", "/device/sync", { status: { ...status, robot: null } }, key)).status).toBe(400);
  });

  it("never stores the key, and stops it at once when it is cancelled", async () => {
    const { key, device } = await newKey();
    const dump = JSON.stringify([(await env.DB.prepare("SELECT * FROM pit_devices").all()).results, (await env.DB.prepare("SELECT * FROM audit_log").all()).results]);
    expect(dump).not.toContain(key);
    expect(JSON.stringify((await call("admin", "GET", "/setup")).body)).not.toContain("wpit_");
    await seedConfig(env, yaml(CALLS));
    expect((await call("admin", "DELETE", `/devices/${device.id}`)).status).toBe(200);
    expect((await call(null, "POST", "/device/sync", { status }, key)).body.error).toBe("bad_key");
    expect((await call(null, "POST", "/device/call", { userId: "U1" }, key)).body.error).toBe("bad_key");
    for (const k of ["", "wpit_x", `${key}x`]) expect((await call(null, "POST", "/device/sync", { status }, k)).status).toBe(401);
    expect(slack).toEqual([]);
  });

  describe("call to pit", () => {
    let key: string;
    const cfg = () => {
      const r = parseConfigYaml(yaml(CALLS));
      if (!r.ok) throw new Error(r.errors.join());
      return r.config;
    };
    beforeEach(async () => {
      await seedConfig(env, yaml(CALLS));
      key = (await newKey()).key;
    });
    const ring = (userId: string) => call(null, "POST", "/device/call", { userId }, key);

    it("posts once in the channel and mentions one person", async () => {
      expect((await ring("U1")).body).toEqual({ name: "Avery Chen" });
      expect(slack).toHaveLength(1);
      expect(slack[0].url).toContain("chat.postMessage");
      expect(slack[0].body).toMatchObject({ channel: "C0PIT", text: "<@U1> you're needed in the pit." });
      expect((await call("mentor", "GET", "/overview")).body.calls).toMatchObject([{ name: "Avery Chen", ok: true }]);
    });

    it("won't ping the same person twice in a row, even at the same moment", async () => {
      const both = await Promise.all([ring("U1"), ring("U1")]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(slack).toHaveLength(1);
      expect((await ring("U2")).status).toBe(200);
      await callToPit(env, cfg(), "U1", Date.now() + CALL_AGAIN_MS + 1000);
      expect(slack).toHaveLength(3);
    });

    it("only calls people on the pit roster", async () => {
      for (const u of ["U4", "U_EXCLUDED", "U_NOPE", "!channel"]) expect((await ring(u)).status).toBe(404);
      expect(slack).toEqual([]);
    });

    it("says so when Slack refuses, and lets them try again", async () => {
      slackOk = false;
      expect((await ring("U1")).body.error).toBe("slack_failed");
      expect((await call("mentor", "GET", "/overview")).body.calls[0].ok).toBe(false);
      slackOk = true;
      expect((await ring("U1")).status).toBe(200);
    });

    it("doesn't ping again when Slack's answer is lost, because the message may be there", async () => {
      const lost: (() => Response)[] = [
        () => { throw new TypeError("connection lost"); },
        () => new Response("<html>Bad gateway</html>", { status: 502 }),
        () => Response.json({ ok: false, error: "internal_error" }),
      ];
      for (const [i, answer] of lost.entries()) {
        let posts = 0;
        vi.stubGlobal("fetch", async () => (posts++, answer()));
        const who = `U${i + 1}`;
        expect(await ring(who)).toMatchObject({ status: 502, body: { error: "slack_unsure" } });
        expect((await ring(who)).status).toBe(429);
        expect(posts).toBe(1);
      }
      expect((await call("mentor", "GET", "/overview")).body.calls.map((c: any) => c.ok)).toEqual([null, null, null]);
    });

    it("stops a stuck key", async () => {
      await env.DB.prepare(`INSERT INTO pit_calls (user_id, at, ok) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20) SELECT 'X' || i, ?1, 1 FROM n`).bind(Date.now()).run();
      expect((await ring("U1")).status).toBe(429);
      expect(slack).toEqual([]);
    });
  });
});

describe("shift times", () => {
  it("are in the team's time zone, on the days the clocks change too", () => {
    // Clocks go forward on March 14, 2027 and back on November 7.
    for (const day of ["2027-03-05", "2027-03-13", "2027-03-14", "2027-03-15", "2027-11-07"])
      for (const t of ["00:30", "08:00", "17:45"]) expect([day, clock(at(day, t))]).toEqual([day, t]);
    expect(new Date(at("2027-03-05", "08:00")).toISOString()).toBe("2027-03-05T13:00:00.000Z");
    expect(new Date(at("2027-03-19", "08:00")).toISOString()).toBe("2027-03-19T12:00:00.000Z");
  });
  it("can end after midnight, and must be complete", () => {
    const t = shiftTimes("2027-03-13", "22:00", "01:00")!;
    expect(t.endAt - t.startAt).toBe(3 * HOUR);
    expect(shiftTimes("", "08:00", "10:00")).toBeNull();
    expect(byDay([{ startAt: at("2027-03-05", "23:00") }, { startAt: at("2027-03-06", "01:00") }]).map((d) => d.day)).toEqual(["2027-03-05", "2027-03-06"]);
  });
  it("finds who is on now and next", () => {
    const s = [[0, 10], [10, 20], [10, 30], [20, 30]].map(([startAt, endAt]) => ({ startAt, endAt }));
    expect(currentShifts(s, 5)).toEqual({ on: [s[0]], next: [s[1], s[2]] });
    expect(currentShifts(s, 10).on).toEqual([s[1], s[2]]);
    expect(currentShifts(s, 30)).toEqual({ on: [], next: [] });
  });
});
