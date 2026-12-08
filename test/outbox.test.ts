/**
 * DM outbox (src/slack/outbox.ts) and the other limits that keep one cron run inside the 50
 * subrequests Cloudflare's free plan allows (Slack calls and D1 queries both count).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "x", drive: "y" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import worker from "../src/index";
import { DM_OUTBOX_CRON } from "../src/slack/outbox";
import { runScheduledJobs } from "../src/jobs/index";
import { MAX_PUBLISH_PER_TICK, publishDueEvents } from "../src/jobs/publish";
import { DRAIN_MAX, MAX_ATTEMPTS, STALE_CLAIM_MS, STUCK_AFTER_MS, drainDmOutbox, drainIfStuck, queueDms, type QueuedDm } from "../src/slack/outbox";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";

const FREE_PLAN_SUBREQUESTS = 50;

/** Count D1 round trips (a batch is one) on this env. */
function countD1(env: any): { n: number } {
  const c = { n: 0 };
  const db = env.DB;
  const wrap = (s: any): any =>
    new Proxy(s, {
      get(t, p) {
        if (p === "bind") return (...a: unknown[]) => wrap(t.bind(...a));
        if (p === "first" || p === "all" || p === "run" || p === "raw")
          return (...a: unknown[]) => {
            c.n++;
            return t[p](...a);
          };
        return t[p];
      },
    });
  env.DB = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (q: string) => wrap(t.prepare(q));
      if (p === "batch")
        return (stmts: unknown[]) => {
          c.n++;
          return t.batch(stmts);
        };
      return (t as any)[p];
    },
  });
  return c;
}

interface World {
  /** Slack + Google calls made. */
  fetches: number;
  /** Users DMed, in order. */
  dms: string[];
  /** Slack error per user id for conversations.open. */
  fail: Record<string, string>;
  calendar: Record<string, unknown>[];
  roster: string[];
}

function fakeWorld(): World {
  const w: World = { fetches: 0, dms: [], fail: {}, calendar: [], roster: [] };
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      w.fetches++;
      const url = String(typeof input === "string" ? input : input.url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("googleapis.com/calendar")) return json({ items: w.calendar });
      if (url.includes("conversations.open")) {
        const err = w.fail[body.users];
        return err ? json({ ok: false, error: err }) : json({ ok: true, channel: { id: `D_${body.users}` } });
      }
      if (url.includes("chat.postMessage")) {
        if (String(body.channel).startsWith("D_")) w.dms.push(String(body.channel).slice(2));
        return json({ ok: true, ts: `${w.fetches}.1`, channel: body.channel });
      }
      if (url.includes("usergroups.users.list")) return json({ ok: true, users: w.roster });
      if (url.includes("usergroups.list")) return json({ ok: true, usergroups: [] });
      if (url.includes("users.list")) return json({ ok: true, members: w.roster.map((id) => ({ id, name: id })) });
      return json({ ok: true, ts: "1.1", channel: "C1" });
    }),
  );
  return w;
}

const dm = (userId: string, text = "hello"): QueuedDm => ({ userId, text, meta: { kind: "rsvp_reminder", eventId: "ev1" } });
const users = (n: number) => Array.from({ length: n }, (_, i) => `U${100 + i}`);

let env: any;
beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
});
afterEach(() => vi.unstubAllGlobals());

const waiting = async () => Number(await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_outbox").first("n"));
const logRows = async () => (await env.DB.prepare("SELECT user_id, kind, event_id, ok, error FROM dm_log ORDER BY id").all()).results as any[];

describe("DM outbox", () => {
  it("sends a run's worth, oldest first, inside one invocation's subrequests, and logs each DM", async () => {
    const w = fakeWorld();
    const all = users(45);
    await queueDms(env, all.map((u) => dm(u)));
    const d1 = countD1(env);

    const s = await drainDmOutbox(env);
    expect(d1.n).toBe(2); // one batch to claim, one to log and delete
    expect(d1.n + w.fetches).toBeLessThanOrEqual(FREE_PLAN_SUBREQUESTS);
    expect(s).toEqual({ sent: DRAIN_MAX, failed: 0, released: 0, stale: 0 });
    expect(w.dms).toEqual(all.slice(0, DRAIN_MAX));
    expect(await waiting()).toBe(45 - DRAIN_MAX);
    const logged = await logRows();
    expect(logged).toHaveLength(DRAIN_MAX);
    expect(logged[0]).toEqual({ user_id: "U100", kind: "rsvp_reminder", event_id: "ev1", ok: 1, error: null });

    await drainDmOutbox(env);
    await drainDmOutbox(env);
    expect(w.dms).toEqual(all); // everyone exactly once
    expect(await waiting()).toBe(0);
    expect(await drainDmOutbox(env)).toEqual({ sent: 0, failed: 0, released: 0, stale: 0 });
  });

  it("keeps the blocks of a queued DM", async () => {
    fakeWorld();
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "*Team meeting*" } }];
    await queueDms(env, [{ userId: "U1", text: "fallback", blocks, meta: { kind: "slip_reminder", eventId: null } }]);
    await drainDmOutbox(env);
    const post = vi.mocked(fetch).mock.calls.find((c) => String(c[0]).includes("chat.postMessage"))!;
    expect(JSON.parse(String(post[1]!.body)).blocks).toEqual(blocks);
    expect((await env.DB.prepare("SELECT text FROM dm_log").first("text")) as string).toBe("*Team meeting*");
  });

  it("a refusal from Slack is logged as failed and not retried; the rest still go out", async () => {
    const w = fakeWorld();
    w.fail.U2 = "user_not_found";
    await queueDms(env, [dm("U1"), dm("U2"), dm("U3")]);
    expect(await drainDmOutbox(env)).toEqual({ sent: 2, failed: 1, released: 0, stale: 0 });
    expect(w.dms).toEqual(["U1", "U3"]);
    expect(await waiting()).toBe(0);
    const failed = (await logRows()).find((r) => r.user_id === "U2");
    expect(failed.ok).toBe(0);
    expect(failed.error).toContain("user_not_found");
  });

  it("a rate limit stops the run and the DMs wait for the next one, up to MAX_ATTEMPTS", async () => {
    const w = fakeWorld();
    w.fail.U2 = "ratelimited";
    await queueDms(env, [dm("U1"), dm("U2"), dm("U3")]);
    expect(await drainDmOutbox(env)).toEqual({ sent: 1, failed: 0, released: 2, stale: 0 });
    expect(w.dms).toEqual(["U1"]);
    // U3 was never attempted, so it has not used an attempt.
    expect((await env.DB.prepare("SELECT user_id, attempts, claimed_at FROM dm_outbox ORDER BY id").all()).results).toEqual([
      { user_id: "U2", attempts: 1, claimed_at: null },
      { user_id: "U3", attempts: 0, claimed_at: null },
    ]);

    delete w.fail.U2;
    expect(await drainDmOutbox(env)).toMatchObject({ sent: 2, failed: 0 });
    expect(w.dms).toEqual(["U1", "U2", "U3"]);

    // Something that keeps failing is given up on after MAX_ATTEMPTS and logged.
    w.fail.U9 = "ratelimited";
    await queueDms(env, [dm("U9")]);
    for (let i = 0; i < MAX_ATTEMPTS; i++) await drainDmOutbox(env);
    expect(await waiting()).toBe(0);
    expect((await logRows()).filter((r) => r.user_id === "U9")).toEqual([expect.objectContaining({ ok: 0 })]);
  });

  it("a network failure (or the subrequest limit) releases the DM instead of losing it", async () => {
    const w = fakeWorld();
    await queueDms(env, [dm("U1"), dm("U2")]);
    const s = await drainDmOutbox(env, Date.now(), {
      fetchImpl: async () => {
        throw new Error("Too many subrequests.");
      },
    });
    expect(s).toEqual({ sent: 0, failed: 0, released: 2, stale: 0 });
    expect(await waiting()).toBe(2);
    expect(await drainDmOutbox(env)).toMatchObject({ sent: 2 });
    expect(w.dms).toEqual(["U1", "U2"]);
  });

  it("never re-sends a DM whose run died before recording the result", async () => {
    const w = fakeWorld();
    const now = Date.now();
    await queueDms(env, [dm("U1"), dm("U2")], now);
    await env.DB.prepare("UPDATE dm_outbox SET claimed_at = ?1, attempts = 1 WHERE user_id = 'U1'").bind(now).run();

    // Still inside the grace period: left alone, and not sent by another run.
    expect(await drainDmOutbox(env, now + 60_000)).toMatchObject({ sent: 1, stale: 0 });
    expect(w.dms).toEqual(["U2"]);
    expect(await waiting()).toBe(1);

    expect(await drainDmOutbox(env, now + STALE_CLAIM_MS + 1)).toMatchObject({ sent: 0, stale: 1 });
    expect(w.dms).toEqual(["U2"]);
    expect(await waiting()).toBe(0);
    const row = (await logRows()).find((r) => r.user_id === "U1");
    expect(row).toMatchObject({ ok: 0, kind: "rsvp_reminder" });
    expect(row.error).toContain("Not confirmed");
  });

  it("the every-minute cron trigger only drains; the 5-minute one runs the jobs", async () => {
    const w = fakeWorld();
    await queueDms(env, [dm("U1")]);
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;

    await worker.scheduled({ cron: DM_OUTBOX_CRON, scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);
    await Promise.all(waits);
    expect(w.dms).toEqual(["U1"]);
    expect(w.fetches).toBe(2); // no calendar sync, no roster refresh
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM calendar_sync").first("n")).toBe(0);

    await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController, env, ctx);
    await Promise.all(waits);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM calendar_sync").first("n")).toBe(1);
  });

  it("the 5-minute run sends a few itself only when DMs have been stuck (missing cron trigger)", async () => {
    const w = fakeWorld();
    const now = Date.now();
    await queueDms(env, users(8).map((u) => dm(u)), now);
    expect(await drainIfStuck(env, now + 60_000)).toBeNull();
    expect(w.dms).toHaveLength(0);
    const s = await drainIfStuck(env, now + STUCK_AFTER_MS + 1);
    expect(s).toMatchObject({ sent: 5 });
    expect(await waiting()).toBe(3);
  });
});

describe("one cron run stays inside the free plan's subrequests", () => {
  it("an RSVP reminder to 40 people costs the run a few queries, and the DMs follow from the outbox", async () => {
    const w = fakeWorld();
    w.roster = users(40);
    const start = Date.parse("2026-11-10T23:00:00Z");
    w.calendar = [{ id: "m1", status: "confirmed", summary: "Team Meeting", start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 7_200_000).toISOString() } }];
    await insertEvent(env, { gcal_event_id: "m1", calendar_id: "cal@test", title: "Team Meeting", type_id: "meeting", start_at: start, end_at: start + 7_200_000, published_at: start - 5 * 86_400_000, message_ts: "1.1", channel_id: "C0MEETING" });
    // An earlier tick in the same hour: loads the roster, reminder (24h before) not due yet.
    await runScheduledJobs(env, new Date(start - 24 * 3_600_000 - 10 * 60_000));
    expect(await waiting()).toBe(0);

    const d1 = countD1(env);
    w.fetches = 0;
    const summary = await runScheduledJobs(env, new Date(start - 24 * 3_600_000 + 5 * 60_000));
    expect(summary.errors).toEqual([]);
    expect(await waiting()).toBe(40);
    expect(w.dms).toHaveLength(0);
    expect(d1.n + w.fetches).toBeLessThan(FREE_PLAN_SUBREQUESTS - 15);

    // Two outbox runs deliver all 40, each inside its own budget.
    for (let i = 0; i < 2; i++) {
      d1.n = 0;
      w.fetches = 0;
      await drainDmOutbox(env);
      expect(d1.n + w.fetches).toBeLessThanOrEqual(FREE_PLAN_SUBREQUESTS);
    }
    expect(w.dms.slice().sort()).toEqual(users(40));
    expect(await waiting()).toBe(0);
  });

  it("posts at most MAX_PUBLISH_PER_TICK events per run and records the weekly run only when none are left", async () => {
    fakeWorld();
    const cfg = testConfig();
    // Sunday Nov 8 2026 18:00 EST weekly run; seven meetings in the coming week.
    const run = Date.parse("2026-11-08T23:00:00Z");
    for (let i = 0; i < 7; i++) {
      const start = run + (i + 1) * 20 * 3_600_000;
      await insertEvent(env, { gcal_event_id: `m${i}`, type_id: "meeting", title: `Meeting ${i}`, start_at: start, end_at: start + 3_600_000 });
    }
    const published = async () => Number(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE message_ts IS NOT NULL").first("n"));
    const recorded = async () => !!(await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job = 'weekly:meeting'").first());

    const s1 = await publishDueEvents(env, cfg, new Date(run + 60_000));
    expect(s1).toMatchObject({ published: MAX_PUBLISH_PER_TICK, failed: 0, deferred: 7 - MAX_PUBLISH_PER_TICK, weeklyRuns: 0 });
    expect(await published()).toBe(MAX_PUBLISH_PER_TICK);
    expect(await recorded()).toBe(false);

    const s2 = await publishDueEvents(env, cfg, new Date(run + 6 * 60_000));
    expect(s2).toMatchObject({ published: 7 - MAX_PUBLISH_PER_TICK, deferred: 0, weeklyRuns: 1 });
    expect(await published()).toBe(7);
    expect(await recorded()).toBe(true);
    // Nothing is posted twice.
    expect((await publishDueEvents(env, cfg, new Date(run + 11 * 60_000))).published).toBe(0);
  });

  it("a run that publishes leaves the hourly roster refresh for the next tick", async () => {
    const w = fakeWorld();
    w.roster = users(3);
    const run = Date.parse("2026-11-08T23:00:00Z");
    // Warm-up in the previous hour: roster loaded once.
    await runScheduledJobs(env, new Date(run - 30 * 60_000));
    const start = run + 2 * 86_400_000;
    w.calendar = [{ id: "m1", status: "confirmed", summary: "Team Meeting", start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(start + 3_600_000).toISOString() } }];

    const s1 = await runScheduledJobs(env, new Date(run - 25 * 60_000)); // sync inserts the meeting
    expect(s1.sync?.inserted).toBe(1);
    const d1 = countD1(env);
    w.fetches = 0;
    const s2 = await runScheduledJobs(env, new Date(run)); // 18:00 Sunday: weekly publish, new hour
    expect(s2.publish?.published).toBe(1);
    expect(s2.rosterRefreshed).toBe(false);
    expect(s2.errors).toEqual([]);
    expect(d1.n + w.fetches).toBeLessThan(FREE_PLAN_SUBREQUESTS);

    const s3 = await runScheduledJobs(env, new Date(run + 5 * 60_000));
    expect(s3.rosterRefreshed).toBe(true);
  });
});

describe("Worker entry module", () => {
  it("exports only handlers (the Workers runtime refuses to start otherwise)", async () => {
    const entry: Record<string, unknown> = await import("../src/index");
    for (const [name, value] of Object.entries(entry)) {
      expect(["function", "object"], `export ${name}`).toContain(typeof value);
      expect(value, `export ${name}`).not.toBeNull();
    }
  });
});
