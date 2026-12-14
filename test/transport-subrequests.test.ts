/**
 * Transport's message jobs stay inside the free plan's 50 subrequests per invocation however many
 * events, riders and managers there are (#36): the same number of D1 round trips for 8 events as
 * for 2, no Slack call at all (the DMs are queued in the DM outbox), and one row queued per DM.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import { syncTransport } from "../src/apps/transport/sync";
import { runAnnounce, runChaperoneCheck, runReminders, runTomorrow } from "../src/apps/transport/jobs";
import { getConfig } from "../src/config/load";
import { DateTime } from "luxon";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const YAML =
  TEST_CONFIG_YAML.replace("viewers: [viewer@team3467.org]", "viewers: [viewer@team3467.org, coord@team3467.org]") +
  `
hub:
  apps:
    transport: { enabled: true }
transport:
  send_messages: true
  coordinators: [coord@team3467.org]
  pickup_locations:
    - { id: whs, name: "Windham High School" }
  bus_templates:
    - id: bus
      label: Team bus
      capacity: 40
      depart: { location: whs, before_start: 90m }
      return: { after_end: 30m }
      chaperones: { min: 1, max: 2 }
  rules:
    - id: comp
      match: { title_contains: [competition] }
      buses: [bus]
      deadline_before: 2d
      reminders: [{ before: 3d }]
`;

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

/** Count D1 round trips (a batch is one, as on Cloudflare) and outbound fetches. */
function counting(env: any) {
  const c = { d1: 0, fetches: 0 };
  const db = env.DB;
  const wrap = (stmt: any): any => ({
    bind: (...a: unknown[]) => wrap(stmt.bind(...a)),
    first: (...a: unknown[]) => (c.d1++, stmt.first(...a)),
    all: () => (c.d1++, stmt.all()),
    raw: () => (c.d1++, stmt.raw()),
    run: () => (c.d1++, stmt.run()),
    _inner: stmt,
  });
  env.DB = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (stmts: any[]) => (c.d1++, db.batch(stmts.map((s) => s._inner))),
  };
  return c;
}

/** A world with `n` competitions on the same day, each with a bus; returns the job counts. */
async function measure(n: number) {
  const env: any = makeEnv();
  await seedConfig(env, YAML);
  const now = Date.now();
  const start = DateTime.fromMillis(now + 10 * DAY, { zone: (await getConfig(env)).timezone }).set({ hour: 9, minute: 0 }).toMillis();
  let slack = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://slack.com/")) slack++;
      if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/")) {
        return json({
          items: Array.from({ length: n }, (_, i) => ({
            id: `g${i}`,
            status: "confirmed",
            summary: `District Competition ${i}`,
            start: { dateTime: new Date(start + i * 60_000).toISOString() },
            end: { dateTime: new Date(start + 8 * HOUR).toISOString() },
          })),
        });
      }
      return json({ ok: false, error: "not_mocked" });
    }),
  );
  const users = ["U1", "U2", "U3", "U4", "U5", "U6"];
  for (const u of users) {
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?1, NULL, 0, 0, ?2)").bind(u, now).run();
    await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(u).run();
  }
  for (const [id, email] of [
    ["UADMIN", "admin@team3467.org"],
    ["UCOORD", "coord@team3467.org"],
    ["UVIEW", "viewer@team3467.org"],
  ]) {
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?1, ?2, 0, 0, ?3)").bind(id, email, now).run();
  }
  const cfg = await getConfig(env);
  await syncTransport(env, cfg, now);
  const buses = (await env.DB.prepare("SELECT id, tevent_id FROM transport_vehicles WHERE kind = 'bus' ORDER BY id").all()).results as any[];
  expect(buses.length).toBe(n);

  const queued = async () => ((await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_outbox").first()) as any).n as number;
  const real = env.DB;
  const run = async (job: () => Promise<number>) => {
    const c = counting(env);
    try {
      const returned = await job();
      return { d1: c.d1, returned, queued: 0 };
    } finally {
      env.DB = real;
    }
  };
  const withQueued = async (job: () => Promise<number>) => {
    const before = await queued();
    const r = await run(job);
    return { ...r, queued: (await queued()) - before };
  };

  const announce = await withQueued(() => runAnnounce(env, cfg, now));
  const reminders = await withQueued(() => runReminders(env, cfg, start - 4 * DAY));
  // No bus has a chaperone, so every event alerts the two managers with a Slack account.
  const chaperones = await withQueued(() => runChaperoneCheck(env, cfg, start - 2 * DAY));
  // U1 rides each bus and the mentor chaperones it: both hear the evening before.
  for (const b of buses) {
    await env.DB.prepare(
      "INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, approved_at, created_at, updated_at) VALUES (?1, 'U1', 'to', 'team_bus', ?2, ?3, ?3, ?3)",
    )
      .bind(b.tevent_id, b.id, now)
      .run();
    await env.DB.prepare("INSERT INTO transport_chaperones (vehicle_id, person, name, phone, signed_up_at) VALUES (?1, 'viewer@team3467.org', 'Vic', NULL, ?2)").bind(b.id, now).run();
  }
  const eve = DateTime.fromMillis(start, { zone: cfg.timezone }).minus({ days: 1 }).set({ hour: 19, minute: 0 }).toMillis();
  const tomorrow = await withQueued(() => runTomorrow(env, cfg, eve));
  const again = await withQueued(() => runTomorrow(env, cfg, eve + HOUR));
  return { announce, reminders, chaperones, tomorrow, again, slack };
}

describe("Transport message jobs and the subrequest limit (#36)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("use the same number of D1 round trips for 8 events as for 2, queue every DM and call Slack for none", async () => {
    const two = await measure(2);
    const eight = await measure(8);

    // Six roster students per event are asked, then reminded.
    expect(two.announce).toMatchObject({ returned: 12, queued: 12 });
    expect(eight.announce).toMatchObject({ returned: 48, queued: 48 });
    expect(eight.reminders).toMatchObject({ returned: 48, queued: 48 });
    // Admin and coordinator per event (the mentor is not a Transport manager).
    expect(two.chaperones).toMatchObject({ returned: 4, queued: 4 });
    expect(eight.chaperones).toMatchObject({ returned: 16, queued: 16 });
    // The evening before: the rider and the chaperone of each bus, once.
    expect(eight.tomorrow).toMatchObject({ returned: 16, queued: 16 });
    expect(eight.again).toMatchObject({ returned: 0, queued: 0 });

    for (const job of ["announce", "reminders", "chaperones", "tomorrow"] as const) {
      expect(eight[job].d1, job).toBe(two[job].d1);
      expect(eight[job].d1, job).toBeLessThan(25);
    }
    expect(two.slack + eight.slack).toBe(0);
  });
});

/** The calendar sync reads each table once per calendar, however many entries the calendar has. */
describe("transport sync subrequests", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function syncCost(entries: number) {
    const env: any = makeEnv();
    await seedConfig(env, YAML);
    const now = Date.now();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          items: Array.from({ length: entries }, (_, i) => ({
            id: `e${i}`,
            status: "confirmed",
            // One competition; the rest are ordinary meetings no rule matches.
            summary: i === 0 ? "District Competition" : `Build meeting ${i}`,
            start: { dateTime: new Date(now + 10 * DAY + i * HOUR).toISOString() },
            end: { dateTime: new Date(now + 10 * DAY + (i + 2) * HOUR).toISOString() },
          })),
        }),
      ),
    );
    const cfg = await getConfig(env);
    await syncTransport(env, cfg, now);
    const real = env.DB;
    const c = counting(env);
    try {
      // A second sync with nothing changed: the steady state of every tick.
      const s = await syncTransport(env, cfg, now);
      expect(s).toMatchObject({ created: 0, updated: 0, cancelled: 0 });
    } finally {
      env.DB = real;
    }
    return c.d1;
  }

  it("costs the same for 60 calendar entries as for 3", async () => {
    const small = await syncCost(3);
    const large = await syncCost(60);
    expect(large).toBe(small);
    expect(large).toBeLessThanOrEqual(8);
  });
});
