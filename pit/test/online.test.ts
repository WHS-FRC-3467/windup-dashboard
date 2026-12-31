import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/app.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { demoEvent, demoOnline, demoRobot } from "../server/demo.ts";
import { PitTests } from "../server/pitTests.ts";
import { PitStore } from "../server/store.ts";
import { pitStatusSchema, syncRequestSchema, syncResponseSchema, type SyncResponse } from "../shared/online.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";

const KEY = `wpit_${"k".repeat(43)}`;
const answer = (over: Partial<SyncResponse> = {}): SyncResponse => ({
  checklist: null, callsOn: true, people: [{ id: "U1", name: "Avery C." }], shifts: [{ id: "s", label: "", startAt: 1, endAt: 2, people: [{ id: "U1", name: "Avery C." }] }], ...over,
});

function setup(key = KEY, db = new PitDb(":memory:").db) {
  const clock = { now: 1_000_000 };
  const store = new PitStore(testConfig({ dashboardKey: key }), () => clock.now);
  const crew = new Crew(db, store, () => clock.now);
  const link = testLink(db, store, crew, () => clock.now);
  const app = createApp(store, crew, new PitTests(db, store), link, testFeed(store), testLogs(db, store), testNotes(db, store), () => {});
  const sent: { url: string; auth: string; body: any; redirect: string }[] = [];
  let reply: () => Response | Promise<Response> = () => Response.json(answer());
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    sent.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body), redirect: init.redirect });
    return reply();
  });
  const call = async (method: string, path: string, body: unknown) => {
    const res = await app.request(`http://localhost/api${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, error: ((await res.json()) as { error?: string }).error };
  };
  return { clock, db, store, crew, link, app, sent, call, reply: (r: typeof reply) => (reply = r) };
}
const offline = (code: string) => () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code } }));
afterEach(() => vi.unstubAllGlobals());

describe("the link to Windup Dashboard", () => {
  it("does nothing without a key", async () => {
    const s = setup("");
    await s.link.sync();
    expect((await s.call("POST", "/online/call", { userId: "U1" })).status).toBe(409);
    expect(s.sent).toEqual([]);
    expect(s.link.snapshot()).toMatchObject({ connected: false, people: [], shifts: [] });
  });

  it("sends a summary the dashboard understands, and keeps the answer for when the internet is gone", async () => {
    const s = setup();
    s.store.setReport(demoRobot());
    s.store.setEvent(demoEvent(0, s.clock.now, "3467"));
    await s.link.sync();
    expect(s.sent[0]).toMatchObject({ url: "https://dashboard.invalid/api/pit/device/sync", auth: `Bearer ${KEY}`, redirect: "error" });
    expect(syncRequestSchema.parse(s.sent[0].body)).toEqual(s.sent[0].body);
    expect(s.sent[0].body.status).toMatchObject({ robot: { tone: "bad" }, battery: { inRobot: "Battery 6" }, pitTest: null });
    expect(s.sent[0].body.status.nextMatch.name).toBeTruthy();
    expect(JSON.stringify(s.sent[0].body)).not.toContain(KEY);

    s.reply(offline("ENOTFOUND"));
    await s.link.sync();
    expect(s.link.snapshot()).toMatchObject({ problem: "Can't reach the dashboard. Check the internet", syncedAt: 1_000_000, shifts: [{ id: "s" }] });
    // A restart with no internet still has the shifts.
    const again = setup(KEY, s.db);
    expect(again.link.snapshot()).toMatchObject({ syncedAt: 1_000_000, people: [{ name: "Avery C." }] });
  });

  it("only tells the TV when something changed", async () => {
    const s = setup();
    await s.link.sync();
    const v = s.link.version;
    await s.link.sync();
    expect(s.link.version).toBe(v);
    s.reply(offline("ENOTFOUND"));
    await s.link.sync();
    await s.link.sync();
    expect(s.link.version).toBe(v + 1);
  });

  it("takes the checklist over once an admin saves one online, and keeps ticks on items that stay", async () => {
    const s = setup();
    s.crew.setChecklist("One\nTwo");
    s.crew.tick(s.crew.snapshot().run.id, "Two", true);
    await s.link.sync();
    expect(s.crew.snapshot().checklist).toBe("One\nTwo");
    expect((await s.call("PUT", "/crew/checklist", { source: "One\nTwo\nThree" })).status).toBe(200);
    s.reply(() => Response.json(answer({ checklist: "Two\nFour" })));
    await s.link.sync();
    expect(s.crew.snapshot().checklist).toBe("Two\nFour");
    expect(Object.keys(s.crew.snapshot().run.done)).toEqual(["Two"]);
    expect(await s.call("PUT", "/crew/checklist", { source: "Mine" })).toEqual({ status: 409, error: "Admins change this list in Windup Dashboard" });
  });

  it("checks a key before saving it, and forgets names when disconnected", async () => {
    const s = setup("");
    expect((await s.call("PUT", "/online/key", { key: "hello" })).error).toBe("That isn't a dashboard key. It starts with wpit_");
    s.reply(() => Response.json({ error: "bad_key", message: "This key isn't valid any more. Ask an admin for a new one." }, { status: 401 }));
    expect((await s.call("PUT", "/online/key", { key: KEY })).error).toContain("isn't valid any more");
    s.reply(() => Response.json({ error: "not_found", message: "Not found" }, { status: 404 }));
    expect((await s.call("PUT", "/online/key", { key: KEY })).error).toBe("Windup Pit is switched off in Windup Dashboard");
    expect(s.store.config.dashboardKey).toBe("");
    s.reply(() => Response.json(answer()));
    expect((await s.call("PUT", "/online/key", { key: ` ${KEY}\n` })).status).toBe(200);
    expect(s.store.config.dashboardKey).toBe(KEY);
    // The key never goes to the TV.
    for (const path of ["state", "online"]) expect(await (await s.app.request(`http://localhost/api/${path}`)).text()).not.toContain("wpit_");
    expect((await s.call("PUT", "/online/key", { key: "" })).status).toBe(200);
    expect(s.link.snapshot()).toMatchObject({ connected: false, people: [] });
    expect(s.db.prepare("SELECT 1 FROM settings WHERE name = 'online'").get()).toBeUndefined();
  });

  it("ignores an answer that makes no sense", async () => {
    const s = setup();
    await s.link.sync();
    s.reply(() => Response.json({ people: "lots" }));
    await s.link.sync();
    expect(s.link.snapshot().people).toHaveLength(1);
    expect(s.link.snapshot().problem).toMatch(/^Something went wrong/);
    s.reply(() => new Response("<html>Sign in to venue Wi-Fi</html>"));
    await s.link.sync();
    expect(s.link.snapshot().people).toHaveLength(1);
  });
});

describe("call to pit", () => {
  const ready = async () => {
    const s = setup();
    await s.link.sync();
    s.sent.length = 0;
    return { ...s, ring: () => s.call("POST", "/online/call", { userId: "U1" }) };
  };

  it("asks once", async () => {
    const s = await ready();
    s.reply(() => Response.json({ name: "Avery Chen" }));
    expect((await s.ring()).status).toBe(200);
    expect(s.sent.map((x) => [x.url.split("/").pop(), x.body])).toEqual([["call", { userId: "U1" }]]);
    expect((await s.call("POST", "/online/call", { userId: "U9" })).error).toContain("isn't on the pit roster");
  });

  it("is clear about whether it was sent, and never tries again by itself", async () => {
    const s = await ready();
    const says = async (r: () => Response | Promise<Response>) => {
      s.reply(r);
      return (await s.ring()).error;
    };
    expect(await says(offline("ENOTFOUND"))).toBe("Not sent. Can't reach the dashboard. Check the internet");
    expect(await says(offline("ECONNRESET"))).toBe("No answer, so Avery C. may not have been called. Check Slack");
    expect(await says(() => Promise.reject(new DOMException("slow", "TimeoutError")))).toContain("may not have been called");
    expect(await says(() => new Response("oops", { status: 502 }))).toContain("may not have been called");
    expect(await says(() => Response.json({ error: "slack_failed", message: "Slack didn't accept the message." }, { status: 502 }))).toBe("Not sent. Slack didn't accept the message.");
    expect(await says(() => Response.json({ error: "just_called", message: "Avery was just called." }, { status: 429 }))).toBe("Not sent. Avery was just called.");
    expect(await says(() => Response.json({ error: "slack_unsure", message: "Slack didn't answer." }, { status: 502 }))).toContain("may not have been called");
    expect(s.sent).toHaveLength(7);
  });

  it("isn't tried when an admin has calls off", async () => {
    const s = setup();
    s.reply(() => Response.json(answer({ callsOn: false })));
    await s.link.sync();
    expect((await s.call("POST", "/online/call", { userId: "U1" })).error).toContain("Calls are off");
    expect(s.sent).toHaveLength(1);
  });

  it("is never sent from the demo", async () => {
    const s = setup();
    s.store.eventSource = "demo";
    s.link.show(syncResponseSchema.parse(demoOnline(s.clock.now)));
    expect((await s.call("POST", "/online/call", { userId: "DEMO1" })).error).toBe("This is a demo, so nothing was sent");
    expect((await s.call("PUT", "/online/key", { key: KEY })).status).toBe(409);
    expect(s.sent).toEqual([]);
  });
});

it("keeps the summary inside the format, whatever is in the pit", async () => {
  const s = setup();
  s.crew.setChecklist("x".repeat(30_000));
  s.store.setReport({ ...demoRobot(), battery: { ...demoRobot().battery, name: "b".repeat(300) } });
  await s.link.sync();
  expect(pitStatusSchema.safeParse(s.sent[0].body.status).success).toBe(true);
});
