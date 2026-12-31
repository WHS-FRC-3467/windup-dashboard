import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { robotAddress } from "../server/config.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { checkInternet } from "../server/internet.ts";
import { findRobotSide, parseDefaultRoute, parseWindowsRoute } from "../server/network.ts";
import { PitTests } from "../server/pitTests.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";
import { LINK_TIMEOUT_MS, PitStore } from "../server/store.ts";
import { setupChecks, type Check, type RobotReport } from "../shared/state.ts";
import { embedUrl } from "../shared/stream.ts";
import { loginItems, plist } from "../scripts/mac-setup.ts";
import { grade, longestGap, sample, type Sample } from "../scripts/network-test.ts";

const report = (over: Partial<RobotReport> = {}): RobotReport => ({
  codeConnected: true,
  systemConnected: true,
  enabled: false,
  fmsAttached: false,
  robotCodeRunning: true,
  battery: { volts: 12.7, name: "Battery 7", restingVolts: 12.9, minVolts: null, enabledSeconds: 0, energyWattHours: 1.5 },
  system: { cpuPercent: 14, tempC: 41, storageFreeBytes: 21.4e9, storageTotalBytes: 32e9, osVersion: "x" },
  devices: [],
  buses: [],
  alerts: [],
  pitTest: null,
  ...over,
});

function setup() {
  let now = 1_000_000;
  const store = new PitStore(testConfig(), () => now);
  const saved: unknown[] = [];
  const { db } = new PitDb(":memory:");
  const crew = new Crew(db, store);
  const app = createApp(store, crew, new PitTests(db, store), testLink(db, store, crew), testFeed(store), testLogs(db, store), testNotes(db, store), (c) => saved.push(c));
  const check = (id: Check["id"]) => setupChecks(store.snapshot()).find((c) => c.id === id)!;
  return { store, app, saved, check, wait: (ms: number) => (now += ms) };
}
const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("robot data", () => {
  it("disappears when reports stop, so it can't look current", () => {
    const { store, check, wait } = setup();
    store.setReport(report());
    expect(check("battery").value).toBe("Battery 7 · 12.7 V");
    wait(LINK_TIMEOUT_MS);
    expect(store.snapshot().robot).toBeNull();
    expect(check("robot").tone).toBe("off");
    expect(check("battery").tone).toBe("off");
    expect(check("link").tone).toBe("bad");
  });

  it("is gray when the robot is unplugged", () => {
    const { store, check } = setup();
    store.setReport(report({ codeConnected: false, systemConnected: false }));
    expect(check("robot")).toMatchObject({ tone: "off", value: "Not connected", detail: "Looking for 10.34.67.2" });
  });

  it("is gray on the field and before the robot's state is known", () => {
    const { store, check } = setup();
    store.setReport(report({ fmsAttached: true }));
    expect(check("robot")).toMatchObject({ tone: "off", value: "On the field" });
    expect(check("battery").tone).toBe("off");
    store.setReport(report({ enabled: null, fmsAttached: null }));
    expect(check("robot").tone).toBe("off");
  });

  it("flags missing robot code and an unread battery tag", () => {
    const { store, check } = setup();
    store.setReport(report({ codeConnected: false }));
    expect(check("robot").value).toBe("No robot code");
    store.setReport(report({ battery: { ...report().battery, name: null } }));
    expect(check("battery")).toMatchObject({ tone: "bad", value: "12.7 V" });
  });
});

describe("server", () => {
  it("accepts a robot report and rejects a wrong one", async () => {
    const { app, store } = setup();
    expect((await app.request("http://127.0.0.1:3467/api/robot", json("POST", report()))).status).toBe(200);
    expect(store.snapshot().robot?.battery.name).toBe("Battery 7");
    expect((await app.request("http://127.0.0.1:3467/api/robot", json("POST", { codeConnected: "yes" }))).status).toBe(400);
  });

  it("refuses other host names and plain form posts", async () => {
    const { app } = setup();
    expect((await app.request("http://evil.example/api/state")).status).toBe(403);
    const post = await app.request("http://localhost/api/robot", { method: "POST", body: JSON.stringify(report()) });
    expect(post.status).toBe(415);
  });

  it("saves only stream links it can play", async () => {
    const { app, saved, store } = setup();
    const put = (url: string) => app.request("http://localhost/api/stream", json("PUT", { url }));
    expect((await put("https://example.com/video")).status).toBe(400);
    expect(saved).toHaveLength(0);
    expect((await put("https://www.twitch.tv/nefirst_red")).status).toBe(200);
    expect(store.snapshot().streamUrl).toBe("https://www.twitch.tv/nefirst_red");
    expect((await put("")).status).toBe(200);
  });
});

it("makes player addresses from stream links", () => {
  expect(embedUrl("https://www.youtube.com/watch?v=abcdefghijk&t=5")).toContain("/embed/abcdefghijk?");
  expect(embedUrl("https://youtu.be/abcdefghijk")).toContain("/embed/abcdefghijk?");
  expect(embedUrl("https://youtube.com/live/abcdefghijk")).toContain("/embed/abcdefghijk?");
  expect(embedUrl("https://twitch.tv/nefirst_red")).toContain("channel=nefirst_red&parent=localhost");
  expect(embedUrl("javascript:alert(1)")).toBeNull();
  expect(embedUrl("https://youtube.com.evil.example/watch?v=abcdefghijk")).toBeNull();
  expect(embedUrl("https://www.youtube.com/")).toBeNull();
});

describe("networks", () => {
  it("finds each side", () => {
    expect(robotAddress(3467)).toBe("10.34.67.2");
    const ip = (address: string) => [{ address, family: "IPv4", internal: false }] as never;
    expect(findRobotSide("10.34.67.2", { en1: ip("192.168.1.5"), en0: ip("10.34.67.15") })).toEqual({ name: "en0", address: "10.34.67.15" });
    expect(findRobotSide("10.34.67.2", { en1: ip("10.34.6.7") })).toBeNull();
    expect(parseDefaultRoute("   route to: default\n  gateway: 172.20.10.1\n  interface: en7\n")).toBe("en7");
    expect(parseDefaultRoute("default via 10.0.0.1 dev eth0 proto static")).toBe("eth0");
    expect(parseDefaultRoute("")).toBeNull();
  });

  it("reads the way to the internet on Windows", () => {
    const ip = (address: string) => [{ address, family: "IPv4", internal: false }] as never;
    const all = { Ethernet: ip("10.34.67.15"), "Wi-Fi": ip("192.168.1.77") };
    const table = (...routes: string[]) => `Network Destination        Netmask          Gateway       Interface  Metric\r\n${routes.join("\r\n")}\r\nPersistent Routes:\r\n          0.0.0.0          0.0.0.0      10.34.67.1       1\r\n`;
    const wifi = "          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.77     35";
    expect(parseWindowsRoute(table(wifi), all)).toBe("Wi-Fi");
    // Windows uses the lowest metric, wherever it is in the list.
    expect(parseWindowsRoute(table(wifi, "          0.0.0.0          0.0.0.0         On-link       10.34.67.15      5"), all)).toBe("Ethernet");
    expect(parseWindowsRoute(table(), all)).toBeNull();
  });

  it("warns when internet traffic would go to the robot", () => {
    const { store, check } = setup();
    store.network = { robotInterface: "en0", robotSideAddress: "10.34.67.15", internetInterface: "en0" };
    expect(check("network")).toMatchObject({ tone: "bad", value: "Sharing one network" });
    store.network.internetInterface = "en7";
    expect(check("network").tone).toBe("good");
  });

  it("is online if any site answers, and remembers when it last was", async () => {
    const start = { online: null, targets: [], checkedAt: null, lastOnlineAt: null };
    const nexusOnly = (async (u: string) => {
      if (u.includes("nexus")) return new Response(null, { status: 403 });
      throw new Error("down");
    }) as unknown as typeof fetch;
    const up = await checkInternet(start, nexusOnly);
    expect(up.online).toBe(true);
    const down = await checkInternet(up, (async () => Promise.reject(new Error("down"))) as unknown as typeof fetch);
    expect(down).toMatchObject({ online: false, lastOnlineAt: up.lastOnlineAt });
  });
});

describe("network test", () => {
  const ok: Sample = { robot: true, internet: true, separate: true };
  it("passes a clean run and fails a long robot gap or an empty run", () => {
    expect(grade(Array(600).fill(ok)).every((l) => l.pass)).toBe(true);
    const gap = [...Array(594).fill(ok), ...Array(6).fill({ ...ok, robot: false })];
    expect(longestGap(gap.map((s) => s.robot))).toBe(6);
    expect(grade(gap)[0].pass).toBe(false);
    expect(grade([]).some((l) => l.pass)).toBe(false);
  });
  it("needs a real reading, not just a connection", () => {
    const { store } = setup();
    store.setReport(report({ battery: { ...report().battery, volts: null } }));
    expect(sample(store.snapshot()).robot).toBe(false);
    expect(sample(null)).toEqual({ robot: false, internet: false, separate: false });
  });
});

it("writes login items that survive odd folder names", () => {
  const items = loginItems({ pit: "/Users/pit/R&D <3467>/pit", home: "/Users/pit/Library/Windup Pit", node: "/opt/homebrew/bin/node", port: 3467 });
  expect(items.map((i) => i.label)).toEqual(["com.team3467.pit.server", "com.team3467.pit.robot", "com.team3467.pit.tv"]);
  expect(plist(items[0])).toContain("<string>/Users/pit/R&amp;D &lt;3467&gt;/pit/server/index.ts</string>");
});
