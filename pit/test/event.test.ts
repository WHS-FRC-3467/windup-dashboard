import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { Crew } from "../server/crew.ts";
import { KEEP_EVENT_MS, PitDb } from "../server/db.ts";
import { DEMO_LENGTH, DEMO_STARTS, demoEvent } from "../server/demo.ts";
import { PitTests } from "../server/pitTests.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";
import { PitStore } from "../server/store.ts";
import {
  BRACKET_4,
  BRACKET_8,
  behindText,
  buildBracket,
  clockText,
  countdown,
  eventSchema,
  fieldNow,
  minutesBehind,
  nextMatch,
  ourMatches,
  sideOf,
  type EventData,
  type Match,
} from "../shared/event.ts";

const MIN = 60_000;
const match = (over: Partial<Match> = {}): Match => ({
  id: "qm1", level: "qual", number: 1, replay: false, red: ["3467", "2", "3"], blue: ["4", "5", "6"], status: "scheduled",
  scheduledAt: 100 * MIN, queueAt: 82 * MIN, startAt: 100 * MIN, redScore: null, blueScore: null, winner: null, breakAfter: null, ...over,
});
const event = (matches: Match[], over: Partial<EventData> = {}): EventData => ({
  key: "x", name: "X", asOf: 0, matches, rankings: [], alliances: [], drawBracket: true, messages: [], pits: {}, map: null, ...over,
});

describe("countdown", () => {
  it("counts down to queuing, then to the start", () => {
    expect(countdown(match(), 80 * MIN)).toEqual({ label: "Queues in", left: 2 * MIN, urgent: false });
    expect(countdown(match({ status: "queuing" }), 90 * MIN)).toMatchObject({ left: 10 * MIN, urgent: true });
    expect(countdown(match({ status: "deck" }), 98 * MIN)).toMatchObject({ label: "On deck, starts in", left: 2 * MIN });
    expect(countdown(match({ status: "field" }), 101 * MIN)).toMatchObject({ label: "On the field", left: null });
  });
  it("doesn't claim we were called when only the estimate has passed", () => {
    expect(countdown(match(), 83 * MIN)).toEqual({ label: "Queuing any minute", left: null, urgent: true });
  });
  it("uses the start when there is no queue time, and never goes below zero", () => {
    expect(countdown(match({ queueAt: null }), 90 * MIN)).toMatchObject({ label: "Starts in", left: 10 * MIN });
    expect(countdown(match({ queueAt: null }), 101 * MIN).left).toBeNull();
    expect(countdown(match({ status: "deck" }), 105 * MIN).left).toBe(0);
    expect(countdown(match({ queueAt: null, startAt: null }), 0).label).toBe("Time not posted");
  });
  it("formats time", () => {
    expect([clockText(45_000), clockText(12.5 * MIN), clockText(65 * MIN + 9000), clockText(59_001)]).toEqual(["0:45", "12:30", "1:05:09", "1:00"]);
  });
});

it("measures how far behind the field is", () => {
  const late = (min: number) => minutesBehind(event([match({ startAt: (100 + min) * MIN })]));
  expect(behindText(late(12))).toBe("12 min behind");
  expect(behindText(late(-5))).toBe("5 min ahead");
  expect(behindText(late(2))).toBe("On time");
  expect(late(1440)).toBeNull(); // moved to another day
  expect(minutesBehind(event([match({ scheduledAt: null })]))).toBeNull();
});

it("finds our next match, including one on the field", () => {
  const e = event([match({ status: "done" }), match({ id: "qm2", number: 2, red: ["9"] }), match({ id: "qm3", number: 3, status: "field" })]);
  expect(nextMatch(e, "3467")?.id).toBe("qm3");
  expect(nextMatch(e, "254")).toBeNull();
});

it("names a break only while play is stopped for it", () => {
  const lunch = match({ status: "done", breakAfter: "Lunch" });
  expect(fieldNow(event([lunch, match({ id: "b" })])).onBreak).toBe("Lunch");
  expect(fieldNow(event([lunch, match({ id: "b", status: "field" })])).onBreak).toBeNull();
  expect(fieldNow(event([match({ status: "done", breakAfter: "Alliance selection" })])).onBreak).toBe("Alliance selection");
  expect(fieldNow(event([match({ breakAfter: "Lunch" })])).onBreak).toBeNull();
});

describe("bracket", () => {
  it.each([["8", BRACKET_8], ["4", BRACKET_4]])("sends every alliance somewhere until it has lost twice (%s)", (_, layout) => {
    const used = layout.flatMap((s) => [s.red, s.blue]).map((x) => JSON.stringify(x));
    expect(new Set(used).size).toBe(used.length);
    const last = { upper: layout.filter((s) => s.bracket === "upper").at(-1)!.number, lower: layout.at(-1)!.number };
    for (const s of layout) {
      if (s.number !== last.upper && s.number !== last.lower) expect(used).toContain(JSON.stringify({ winner: s.number }));
      expect(used.includes(JSON.stringify({ loser: s.number }))).toBe(s.bracket === "upper");
    }
  });
  const alliances = Array.from({ length: 8 }, (_, i) => [`${i + 1}0`, `${i + 1}1`, `${i + 1}2`]);
  it("works out who plays next from results when the match has no teams yet", () => {
    const sf = (number: number, winner: "red" | "blue" | null) => match({ id: `sf${number}`, level: "playoff", number, red: [], blue: [], winner });
    const b = buildBracket(event([sf(1, "blue"), sf(2, "red"), sf(7, null)], { alliances }), "82")!;
    expect(b.cards[6].redTeam).toEqual({ alliance: 8, text: "80 81 82", ours: true });
    expect(b.cards[4].redTeam.alliance).toBe(1); // lost match 1
    expect(b.cards[7].redTeam.text).toBe("Winner of 3");
  });
  it("trusts the teams in the match over the expected side, in any order", () => {
    const m = match({ id: "sf7", level: "playoff", number: 7, red: ["42", "40", "41"], blue: ["12"] });
    const b = buildBracket(event([m], { alliances }), "3467")!;
    expect([b.cards[6].redTeam.alliance, b.cards[6].blueTeam.alliance]).toEqual([4, 1]);
  });
  it("doesn't guess at formats it doesn't know", () => {
    expect(buildBracket(event([], { alliances: alliances.slice(0, 2) }), "3467")).toBeNull();
    expect(buildBracket(event([]), "3467")).toBeNull();
  });
});

describe("demo event", () => {
  it("is consistent at every minute from start to finish", () => {
    let done = 0;
    for (let t = 0; t <= DEMO_LENGTH; t += MIN) {
      const e = eventSchema.parse(demoEvent(t, 0, "3467"));
      const count = (s: Match["status"]) => e.matches.filter((m) => m.status === s).length;
      expect(count("field")).toBeLessThanOrEqual(1);
      expect(count("deck")).toBeLessThanOrEqual(1);
      expect(count("done")).toBeGreaterThanOrEqual(done);
      done = count("done");
      // Nothing is played after something that hasn't been.
      expect(e.matches.findLastIndex((m) => m.status === "done")).toBe(done - 1);
      for (const m of e.matches) {
        expect(new Set([...m.red, ...m.blue]).size).toBe(m.red.length + m.blue.length);
        if (m.status !== "scheduled" && m.status !== "soon") expect(m.red.length).toBe(3);
      }
      if (e.alliances.length) expect(new Set(e.alliances.flat()).size).toBe(24);
    }
    const end = demoEvent(DEMO_LENGTH, 0, "3467");
    expect(end.matches.every((m) => m.status === "done")).toBe(true);
    const f = buildBracket(end, "3467")!.finals;
    expect(Math.max(f.redWins, f.blueWins)).toBe(2);
    expect(end.alliances.flat()).toContain("3467");
  });
  it("starts where it says", () => {
    expect(nextMatch(demoEvent(DEMO_STARTS.quals, 0, "3467"), "3467")?.level).toBe("qual");
    expect(demoEvent(DEMO_STARTS.playoffs, 0, "3467").matches.some((m) => m.level === "playoff")).toBe(true);
    const e = demoEvent(DEMO_STARTS.quals, 0, "3467");
    expect(ourMatches(e, "3467").every((m) => sideOf(m, "3467"))).toBe(true);
  });
});

describe("storage", () => {
  it("brings event data back after a restart, but not old data", () => {
    const file = join(mkdtempSync(join(tmpdir(), "pit-")), "pit.db");
    const e = event([match()], { asOf: 1000 });
    const first = new PitDb(file);
    expect(first.loadEvent()).toBeNull();
    first.saveEvent({ ...e, name: "Old" });
    first.saveEvent(e);
    first.close();
    const second = new PitDb(file);
    expect(second.loadEvent(1000 + KEEP_EVENT_MS - 1)).toEqual(e);
    expect(second.loadEvent(1000 + KEEP_EVENT_MS)).toBeNull();
    second.close();
  });
});

it("sends the event once, then only state, until the event changes", async () => {
  const store = new PitStore(testConfig());
  store.setEvent(event([match()]));
  const { db } = new PitDb(":memory:");
  const crew = new Crew(db, store);
  const res = await createApp(store, crew, new PitTests(db, store), testLink(db, store, crew), testFeed(store), testLogs(db, store), testNotes(db, store), () => {}).request("http://localhost/api/events");
  const reader = res.body!.getReader();
  let text = "";
  const until = async (done: () => boolean) => {
    while (!done()) text += new TextDecoder().decode((await reader.read()).value);
  };
  const sent = (name: string) => text.split(`event: ${name}\n`).length - 1;
  await until(() => sent("state") >= 1);
  store.changed();
  await until(() => sent("state") >= 2);
  expect(sent("event")).toBe(1);
  store.setEvent(event([]));
  await until(() => sent("event") >= 2);
  await reader.cancel();
});
