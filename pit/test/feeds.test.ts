import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/app.ts";
import type { Config } from "../server/config.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { DEMO_LENGTH, DEMO_STARTS, demoEvent } from "../server/demo.ts";
import { buildEvent, readLabel, type Sources } from "../server/feeds/build.ts";
import { EventFeed } from "../server/feeds/feed.ts";
import { nexusAlliancesSchema, nexusMapSchema, nexusStatusSchema, readMap } from "../server/feeds/nexus.ts";
import { currentEvent, streamLink, tbaAlliancesSchema, tbaMatchesSchema, tbaRankingsSchema } from "../server/feeds/tba.ts";
import { PitTests } from "../server/pitTests.ts";
import { PitStore } from "../server/store.ts";
import { fakeFeeds, rawNexus, rawNexusMap, rawTbaAlliances, rawTbaMatches, rawTbaRankings } from "../scripts/fake-feeds.ts";
import { buildBracket, countdown, eventSchema, fieldNow, matchName, nextMatch, type EventData } from "../shared/event.ts";
import { testConfig, testLink, testLogs, testNotes } from "./helpers.ts";

const MIN = 60_000;
const T0 = Date.parse("2027-03-05T14:00:00Z");
/** Real answers are JSON text, so nothing that JSON can't carry may be relied on. */
const wire = (x: unknown) => JSON.parse(JSON.stringify(x));

const sources = (e: EventData, use: { nexus?: boolean; tba?: boolean } = {}): Sources => ({
  key: e.key, name: e.name, now: e.asOf, asOf: e.asOf, pits: e.pits, map: e.map,
  nexus: use.nexus === false ? null : nexusStatusSchema.parse(wire(rawNexus(e))),
  nexusAlliances: use.nexus === false ? [] : nexusAlliancesSchema.parse(wire(e.alliances)),
  tba: use.tba === false ? null : {
    matches: tbaMatchesSchema.parse(wire(rawTbaMatches(e))), rankings: tbaRankingsSchema.parse(wire(rawTbaRankings(e))),
    alliances: tbaAlliancesSchema.parse(wire(rawTbaAlliances(e))), playoffType: 10,
  },
});
const plain = (m: EventData["matches"][number]) => ({ id: m.id, red: m.red, blue: m.blue, status: m.status === "soon" ? "scheduled" : m.status, scores: [m.redScore, m.blueScore], winner: m.winner });
const moments = Array.from({ length: 220 }, (_, i) => Math.round((DEMO_LENGTH * i) / 219));

describe("a whole event, rebuilt from what the services send", () => {
  it("matches the real thing from the first practice match to the last final", () => {
    for (const t of moments) {
      const e = demoEvent(t, T0, "3467");
      const got = buildEvent(sources(e));
      expect(eventSchema.parse(got)).toEqual(got);
      // The demo plays a third final even after 2-0. Otherwise every match, score and status is the same.
      const over = ["red", "blue"].some((s) => e.matches.filter((m) => m.level === "final" && m.winner === s).length >= 2);
      const want = e.matches.filter((m) => !over || m.level !== "final" || m.status === "done");
      expect([t, got.matches.map(plain)]).toEqual([t, want.map(plain)]);
      expect(got.rankings).toEqual(e.rankings);
      expect(got.alliances).toEqual(e.alliances);
      expect(got.pits).toEqual(e.pits);
      expect(got.messages.map((m) => m.text)).toEqual([...e.messages].sort((a, b) => b.at - a.at).map((m) => m.text));
      expect(nextMatch(got, "3467")?.id).toBe(nextMatch({ ...e, matches: want }, "3467")?.id);
      expect(fieldNow(got).field?.id).toBe(fieldNow(e).field?.id);
    }
  });

  it("still has the schedule and scores without Nexus", () => {
    const e = demoEvent(DEMO_STARTS.quals + 90 * MIN, T0, "3467");
    const got = buildEvent(sources(e, { nexus: false }));
    const quals = e.matches.filter((m) => m.level === "qual");
    expect(got.matches.map((m) => [m.id, m.status === "done", m.redScore, m.startAt])).toEqual(quals.map((m) => [m.id, m.status === "done", m.redScore, m.startAt]));
    expect(countdown(nextMatch(got, "3467")!, e.asOf).label).toBe("Starts in");
  });

  it("still has the queue without The Blue Alliance", () => {
    for (const t of moments) {
      const e = demoEvent(t, T0, "3467");
      const got = buildEvent(sources(e, { tba: false }));
      const wrong = got.matches.filter((m, i) => plain(m).status !== plain(e.matches[i]).status);
      // Only the last match before a pause can be in doubt, for a few minutes, because Nexus doesn't say it is over.
      expect(wrong.length).toBeLessThanOrEqual(1);
      expect(got.rankings).toEqual([]);
    }
  });

  it("puts the pit map back where it was", () => {
    const e = demoEvent(0, T0, "3467");
    expect(readMap(nexusMapSchema.parse(wire(rawNexusMap(e))))).toEqual({ map: e.map, pits: e.pits });
  });
});

describe("what real events do", () => {
  const now = T0;
  type M = Record<string, unknown> & { times?: Record<string, number | null> };
  const nexus = (matches: M[], nowQueuing: string | null = null) =>
    nexusStatusSchema.parse({ dataAsOfTime: now, nowQueuing, matches: matches.map((m) => ({ redTeams: ["1", "2", "3"], blueTeams: ["4", "5", "6"], times: {}, ...m })) });
  const tba = (list: [string, number, number | null, number?][], playoffType = 10): Sources["tba"] => ({
    playoffType, rankings: null, alliances: [],
    matches: tbaMatchesSchema.parse(list.map(([level, n, red, at]) => ({
      comp_level: level, set_number: level === "sf" ? n : 1, match_number: level === "sf" ? 1 : n, time: 1000, predicted_time: null, actual_time: at ? at / 1000 : null,
      winning_alliance: red === null ? "" : red > 50 ? "red" : "blue", alliances: { red: { score: red ?? -1, team_keys: ["frc1"] }, blue: { score: red === null ? -1 : 50, team_keys: ["frc4"] } },
    }))),
  });
  const build = (n: Sources["nexus"], t: Sources["tba"] = null) => buildEvent({ key: "x", name: "X", now, asOf: now, nexus: n, nexusAlliances: [], pits: {}, map: null, tba: t });
  const statuses = (e: EventData) => e.matches.map((m) => `${m.id} ${m.status}`);

  it("reads every kind of label", () => {
    expect(readLabel("Qualification 24 Replay")).toEqual({ level: "qual", number: 24, replay: true });
    expect(readLabel("Practice 3")).toEqual({ level: "practice", number: 3, replay: false });
    expect(readLabel("Final 1")?.level).toBe("final");
    expect([readLabel("Lunch"), readLabel("Playoff"), readLabel("Final 0")]).toEqual([null, null, null]);
  });

  it("knows only the last match 'On field' can be there", () => {
    const on = { status: "On field", times: { actualOnFieldTime: now - MIN } };
    const e = build(nexus([{ label: "Qualification 1", ...on }, { label: "Qualification 2", ...on }, { label: "Qualification 3", ...on }, { label: "Qualification 4", status: "On deck" }], "Qualification 4"));
    expect(statuses(e)).toEqual(["qm1 done", "qm2 done", "qm3 field", "qm4 deck"]);
  });

  it("waits for a score before calling the last match before lunch over, but not forever", () => {
    const n = (minutes: number) => nexus([{ label: "Qualification 1", status: "On field", breakAfter: "Lunch", times: { actualOnFieldTime: now - minutes * MIN } }, { label: "Qualification 2", status: "Queuing soon" }]);
    expect(statuses(build(n(3), tba([["qm", 1, null]])))[0]).toBe("qm1 field");
    expect(statuses(build(n(3), tba([["qm", 1, 80]])))[0]).toBe("qm1 done");
    expect(statuses(build(n(40), tba([["qm", 1, null]])))[0]).toBe("qm1 done");
    expect(fieldNow(build(n(3), tba([["qm", 1, 80]]))).onBreak).toBe("Lunch");
  });

  it("forgets practice matches that were skipped", () => {
    const e = build(nexus([{ label: "Practice 1", status: "On field" }, { label: "Practice 2", status: "Queuing soon" }, { label: "Qualification 1", status: "On field" }, { label: "Qualification 2", status: "Now queuing" }], "Qualification 2"));
    expect(statuses(e)).toEqual(["pm1 done", "pm2 done", "qm1 field", "qm2 queuing"]);
    expect(nextMatch(e, "1")?.id).toBe("qm1");
  });

  it("doesn't take a time that has passed for an estimate", () => {
    const m = [{ label: "Qualification 9", status: "Queuing soon", times: { estimatedQueueTime: now, estimatedStartTime: now } }];
    // Nothing is queuing: nobody knows when.
    expect(countdown(build(nexus(m)).matches[0], now)).toMatchObject({ label: "Time not posted", left: null });
    expect(countdown(build(nexus(m, "Qualification 8")).matches[0], now)).toMatchObject({ label: "Queuing any minute", urgent: true });
  });

  it("shows a replay as its own match, and doesn't give it the first try's score", () => {
    const matches = (status: string, at: number | null) => [
      { label: "Qualification 1", status: "On field", times: { actualOnFieldTime: now - 60 * MIN } },
      { label: "Qualification 2", status: "On field", times: { actualOnFieldTime: now - 50 * MIN } },
      { label: "Qualification 1 Replay", status, times: { actualOnFieldTime: at } },
    ];
    const old = tba([["qm", 1, 80, now - 60 * MIN], ["qm", 2, 80, now - 50 * MIN]]);
    const waiting = build(nexus(matches("On deck", null), "Qualification 1 Replay"), old);
    expect(statuses(waiting)).toEqual(["qm1 done", "qm2 done", "qm1r deck"]);
    expect(waiting.matches.map((m) => m.redScore)).toEqual([null, 80, null]);
    expect(matchName(waiting.matches[2])).toBe("Qual 1 replay");
    const playing = build(nexus(matches("On field", now - 5 * MIN)), old);
    expect(statuses(playing)[2]).toBe("qm1r field");
    const played = build(nexus(matches("On field", now - 5 * MIN)), tba([["qm", 1, 30, now - 4 * MIN], ["qm", 2, 80]]));
    expect(played.matches[2]).toMatchObject({ status: "done", redScore: 30, winner: "blue" });
  });

  it("uses the replay in the bracket", () => {
    const e = build(nexus([{ label: "Playoff 1", status: "On field" }, { label: "Playoff 1 Replay", status: "Now queuing" }], "Playoff 1 Replay"));
    expect(statuses(e)).toEqual(["sf1r queuing"]);
  });

  it("drops the third final when it isn't needed", () => {
    const f = (n: number, status: string) => ({ label: `Final ${n}`, status });
    const e = build(nexus([f(1, "On field"), f(2, "On field"), f(3, "Queuing soon")]), tba([["f", 1, 80], ["f", 2, 90], ["f", 3, null]]));
    expect(statuses(e)).toEqual(["f1 done", "f2 done"]);
    expect(nextMatch(e, "1")).toBeNull();
  });

  it("handles ties, empty stations, undecided alliances and backup teams", () => {
    const [m] = tbaMatchesSchema.parse([{ comp_level: "qm", set_number: 1, match_number: 1, winning_alliance: "", time: null, alliances: { red: { score: 50, team_keys: ["frc1"] }, blue: { score: 50, team_keys: ["frc3467B"] } } }]);
    const e = build(nexus([{ label: "Practice 1", redTeams: ["1", null, "3"], blueTeams: null }, { label: "Qualification 1", status: "On field" }]), { playoffType: 10, rankings: null, alliances: [], matches: [m] });
    expect(e.matches[0]).toMatchObject({ red: ["1", "3"], blue: [] });
    expect(e.matches[1]).toMatchObject({ status: "done", winner: null, redScore: 50 });
    expect(m.alliances.blue.team_keys).toEqual(["3467B"]);
    expect(tbaAlliancesSchema.parse([{ picks: ["frc1", "frc2", "frc3"], backup: { in: "frc9", out: "frc3" } }])).toEqual([["1", "2", "3", "9"]]);
    expect(nexusAlliancesSchema.parse([["1", "2", null], null])).toEqual([["1", "2"], []]);
  });

  it("draws the bracket while alliances are still being picked, and none for formats it doesn't know", () => {
    const pick = (alliances: string[][], playoffType: number | null) =>
      buildBracket(buildEvent({ key: "x", name: "X", now, asOf: now, nexus: null, nexusAlliances: alliances, pits: {}, map: null, tba: { matches: [], rankings: null, alliances: [], playoffType } }), "1");
    expect(pick([["1", "2"]], 10)?.cards[0]).toMatchObject({ redTeam: { text: "1 2", ours: true }, blueTeam: { text: "Alliance 8" } });
    expect(pick([["1", "2"]], 11)?.cards).toHaveLength(5);
    expect(pick(Array(8).fill(["1"]), 4)).toBeNull();
    expect(pick([[], []], 10)).toBeNull();
  });

  it("skips what it can't read instead of failing", () => {
    const e = build(nexus([{ label: "Qualification 1", times: { estimatedStartTime: "soon" as never } }, { label: 5 }, { label: "Robot parade" }, { label: "Qualification 2", redTeams: "?" }] as M[]));
    expect(e.matches.map((m) => m.id)).toEqual(["qm1", "qm2"]);
    expect(nexusStatusSchema.parse({ dataAsOfTime: 1 }).matches).toEqual([]);
    expect(readMap(nexusMapSchema.parse({ size: { x: 100, y: 50 }, pits: { A1: { position: { x: 50, y: 20 }, size: { x: 30, y: 10 }, angle: 90 }, A2: { position: 1 } }, areas: null })).map).toMatchObject({ pits: [{ address: "A1", x: 45, y: 5, w: 10, h: 30 }] });
  });

  it("finds today's event and stream", () => {
    const events = [["2027mawor", "2027-04-02", "2027-04-04"], ["2027njfla", "2027-03-05", "2027-03-07"], ["2027nhdur", "2027-03-19", "2027-03-21"]].map(([key, start_date, end_date]) => ({ key, name: key, start_date, end_date }));
    expect(["2026-12-30", "2027-03-07", "2027-03-08", "2027-04-04", "2027-04-05"].map((d) => currentEvent(events, d)?.key)).toEqual(["2027njfla", "2027njfla", "2027nhdur", "2027mawor", undefined]);
    const casts = [{ type: "youtube", channel: "aaaaaa1", date: "2027-03-05" }, { type: "youtube", channel: "bbbbbb2", date: "2027-03-06" }, { type: "iframe", channel: "<x>" }];
    expect(streamLink(casts, "2027-03-06")).toBe("https://www.youtube.com/watch?v=bbbbbb2");
    expect(streamLink([{ type: "twitch", channel: "nefirst_blue" }], "2027-03-06")).toBe("https://www.twitch.tv/nefirst_blue");
    expect(streamLink([{ type: "iframe", channel: "<x>" }], "2027-03-06")).toBeNull();
  });
});

describe("asking the services", () => {
  function setup(over: Partial<Config> = {}, day = "2027-03-05", start = DEMO_STARTS.quals + 60 * MIN) {
    const clock = { now: T0 + start };
    const { db: raw } = new PitDb(":memory:");
    const db = Object.assign(Object.create(PitDb.prototype), { db: raw }) as PitDb;
    const store = new PitStore(testConfig({ nexusKey: "nexuskey", tbaKey: "tbakey12", ...over }), () => clock.now);
    const saved: Config[] = [];
    const feed = new EventFeed(store, db, { save: (c: Config) => void saved.push(c), now: () => clock.now, urls: { nexus: "https://n.test/nexus", tba: "https://t.test/tba" } });
    const crew = new Crew(raw, store, () => clock.now);
    const app = createApp(store, crew, new PitTests(raw, store), testLink(raw, store, crew), feed, testLogs(raw, store), testNotes(raw, store), () => {});
    const fake = fakeFeeds(() => demoEvent(clock.now - T0, T0, "3467"), "3467", () => day);
    const asked: { path: string; key: string | null; etag: string | null; status: number }[] = [];
    let breakIt: (path: string) => Response | Error | null = () => null;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const u = new URL(url);
      const h = new Headers(init.headers);
      const bad = breakIt(u.pathname);
      if (bad instanceof Error) throw bad;
      const res = bad ?? (await fake.request(u.pathname, { headers: h }));
      asked.push({ path: u.pathname, key: h.get("nexus-api-key") ?? h.get("x-tba-auth-key"), etag: h.get("if-none-match"), status: res.status });
      return res;
    });
    const run = async (ms: number, step = 1000) => {
      for (let t = 0; t < ms; t += step) {
        clock.now += step;
        await feed.poll();
      }
    };
    const put = async (body: object) => {
      const res = await app.request("http://localhost/api/feeds", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, ...((await res.json()) as { error?: string; warning?: string | null }) };
    };
    return { clock, store, db, feed, app, asked, saved, run, put, fail: (f: typeof breakIt) => (breakIt = f), count: (p: string) => asked.filter((a) => a.path === p).length };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("finds our event, fills the screen, and keeps up", async () => {
    const s = setup();
    await s.run(5000);
    const e = s.store.event!;
    expect(e).toMatchObject({ key: "demo", name: "Demo event" });
    expect(e.map?.pits).toHaveLength(30);
    expect(s.store.snapshot()).toMatchObject({ eventSource: "live", streamUrl: "https://www.twitch.tv/firstinspires", streamFound: true, feeds: { auto: true, event: { key: "demo" }, nexus: { problem: null }, tba: { problem: null } } });
    const before = nextMatch(e, "3467")!.id;
    await s.run(100 * MIN, 5000);
    expect(nextMatch(s.store.event!, "3467")!.id).not.toBe(before);
    expect(s.clock.now - s.store.event!.asOf).toBeLessThanOrEqual(20_000);
    expect(s.db.loadEvent(s.clock.now)?.key).toBe("demo");
  });

  it("asks sparingly, and gets only what changed", async () => {
    const s = setup();
    await s.run(10 * MIN);
    expect(s.count("/nexus/event/demo")).toBeGreaterThan(35);
    expect(s.count("/nexus/event/demo")).toBeLessThan(43);
    expect(s.count("/tba/event/demo/matches/simple")).toBeLessThan(22);
    expect(s.count("/nexus/event/demo/map")).toBe(1);
    const matches = s.asked.filter((a) => a.path.endsWith("/matches/simple"));
    expect(matches.slice(1).every((a) => a.etag)).toBe(true);
    expect(matches.filter((a) => a.status === 304).length).toBeGreaterThan(matches.length / 2);
  });

  it("has the alliances within a minute or so of their being picked", async () => {
    const s = setup({}, "2027-03-05", DEMO_STARTS.selection - 30 * MIN);
    await s.run(20 * MIN, 5000);
    const there = () => demoEvent(s.clock.now - T0, T0, "3467").alliances.length > 0;
    while (!there()) await s.run(5000, 5000);
    await s.run(75_000);
    expect(s.store.event!.alliances).toHaveLength(8);
    expect(buildBracket(s.store.event!, "3467")).not.toBeNull();
  });

  it("slows right down when no event is near", async () => {
    const s = setup({}, "2027-04-02");
    await s.run(5000);
    expect(s.store.feeds.event).toMatchObject({ key: "demo", start: "2027-04-02" });
    s.asked.length = 0;
    await s.run(60 * MIN, 5000);
    expect(s.asked.length).toBeLessThan(50);
  });

  it("says what's wrong, backs off, keeps the old data, and recovers", async () => {
    const s = setup();
    await s.run(5000);
    const asOf = s.store.event!.asOf;
    s.fail(() => new TypeError("fetch failed"));
    s.asked.length = 0;
    await s.run(4 * MIN);
    expect(s.store.feeds.nexus.problem).toBe("Can't reach Nexus");
    expect(s.store.event!.asOf).toBe(asOf); // the screen says how old it is
    s.fail(() => null);
    await s.run(3 * MIN);
    expect(s.store.feeds.nexus.problem).toBeNull();
    expect(s.clock.now - s.store.event!.asOf).toBeLessThan(20_000);
  });

  it("uses The Blue Alliance's schedule once Nexus has been gone for 5 minutes", async () => {
    const s = setup();
    await s.run(5000);
    expect(nextMatch(s.store.event!, "3467")!.queueAt).not.toBeNull();
    s.fail((p) => (p.startsWith("/nexus") ? new Response("", { status: 500 }) : null));
    await s.run(4 * MIN);
    expect(nextMatch(s.store.event!, "3467")!.queueAt).not.toBeNull();
    await s.run(4 * MIN);
    expect(nextMatch(s.store.event!, "3467")!.queueAt).toBeNull();
    expect(s.clock.now - s.store.event!.asOf).toBeLessThan(60_000);
    expect(Object.keys(s.store.event!.pits)).toHaveLength(30);
  });

  it("stops asking with a bad key, and slows down when told to", async () => {
    const s = setup({ eventKey: "demo" });
    s.fail((p) => (p.startsWith("/nexus") ? new Response("", { status: 403 }) : new Response("", { status: 429, headers: { "retry-after": "120" } })));
    await s.run(100_000);
    expect(s.store.feeds.nexus.problem).toBe("Nexus doesn't accept the key");
    expect(s.asked.filter((a) => a.path.startsWith("/nexus")).length).toBeLessThanOrEqual(4);
    expect(s.asked.filter((a) => a.path.startsWith("/tba")).length).toBeLessThanOrEqual(5);
  });

  it("isn't stopped by one strange answer", async () => {
    const s = setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    s.fail((p) => (p.endsWith("/rankings") || p.endsWith("/map") ? Response.json("?") : p.endsWith("/pits") ? new Response("<html>Venue Wi-Fi sign-in</html>") : null));
    await s.run(20_000);
    expect(s.store.event!.matches.length).toBeGreaterThan(20);
    expect(s.store.event!.rankings).toEqual([]);
  });

  it("works with only one of the keys", async () => {
    const tba = setup({ nexusKey: "" });
    await tba.run(5000);
    expect(tba.store.event!.matches.length).toBeGreaterThan(20);
    expect(tba.asked.some((a) => a.path.startsWith("/nexus"))).toBe(false);
    const nexus = setup({ tbaKey: "", eventKey: "demo" });
    await nexus.run(5000);
    expect(nexus.store.event!.matches.length).toBeGreaterThan(20);
    const neither = setup({ nexusKey: "", tbaKey: "" });
    await neither.run(5000);
    expect(neither.asked).toEqual([]);
    expect(neither.store.event).toBeNull();
  });

  it("checks keys before saving them, sends each only to its own service, and never shows them", async () => {
    const s = setup({ nexusKey: "", tbaKey: "" });
    expect((await s.put({ nexusKey: "no spaces allowed" })).error).toBe("That doesn't look like a key for Nexus");
    s.fail(() => new Response("", { status: 401 }));
    expect((await s.put({ tbaKey: "wrongwrong" })).error).toBe("The Blue Alliance didn't accept that key. Copy it again");
    expect(s.saved).toEqual([]);
    s.fail(() => new TypeError("offline"));
    expect((await s.put({ tbaKey: "goodtbakey" })).warning).toBe("Saved, but not checked: Can't reach The Blue Alliance");
    s.fail(() => null);
    s.asked.length = 0;
    expect(await s.put({ nexusKey: " goodnexuskey " })).toMatchObject({ status: 200, warning: null });
    await s.run(5000);
    expect(s.saved.at(-1)).toMatchObject({ nexusKey: "goodnexuskey", tbaKey: "goodtbakey" });
    for (const a of s.asked) expect(a.key).toBe(a.path.startsWith("/nexus") ? "goodnexuskey" : "goodtbakey");
    const shown = await (await s.app.request("http://localhost/api/state")).text();
    expect(shown).not.toMatch(/goodnexuskey|goodtbakey/);
    expect((await s.put({ nexusKey: "" })).status).toBe(200);
    expect(s.store.feeds.nexus.hasKey).toBe(false);
  });

  it("switches events cleanly", async () => {
    const s = setup();
    await s.run(5000);
    expect((await s.put({ eventKey: "not/ok" })).error).toBe("Use an event code like 2027njfla");
    await s.put({ eventKey: "2027NJFLA" });
    expect(s.store.event).toBeNull();
    await s.run(5000);
    expect(s.store.feeds).toMatchObject({ auto: false, event: { key: "2027njfla" }, nexus: { note: "Nexus doesn't have this event yet", problem: null } });
    await s.put({ eventKey: "" });
    await s.run(5000);
    expect(s.store.event!.key).toBe("demo");
  });

  it("keeps a typed stream link over the one it finds", async () => {
    const s = setup({ streamUrl: "https://www.twitch.tv/mine" });
    await s.run(5000);
    expect(s.store.snapshot()).toMatchObject({ streamUrl: "https://www.twitch.tv/mine", streamFound: false });
  });
});
