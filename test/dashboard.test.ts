import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendItem, editYaml, moveItem, readRaw, removeItem, setPath } from "../dashboard/src/settings/yamlDoc";
import {
  DAILY_SHUTTLE_DEFAULTS,
  dailyShuttleOf,
  newBusTemplate,
  newPickupLocation,
  newTransportRule,
  rawAppEnabled,
  toggleIn,
  uniqueId,
  validTimeOfDay,
} from "../dashboard/src/settings/transportDefaults";
import {
  applyBoarding,
  boardedCount,
  fmtServiceDate,
  groupByPickup,
  isShuttle,
  kindLabel,
  mileageCsvUrl,
  parseMiles,
  rollCallLeg,
  rollCallOrder,
  rollCallSummary,
  showSlip,
  sortShuttles,
  telHref,
  trackable,
} from "../dashboard/src/apps/transport/logic";
import type { PersonRef, RollCall, VehicleDto } from "../src/apps/transport/types";
import { parseConfigYaml } from "../src/config/schema";
import { TEST_CONFIG_YAML } from "./helpers/config";

const REPO_YAML = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");

describe("settings YAML editing", () => {
  it("keeps comments when the form changes values", () => {
    const out = editYaml(REPO_YAML, (doc) => {
      setPath(doc, ["timezone"], "America/Chicago");
      setPath(doc, ["event_types", 0, "publish", "lead"], "14d");
      setPath(doc, ["access", "viewers"], ["mentor@team3467.org"]);
    });
    expect(out).toContain("# Windup Dashboard configuration.");
    expect(out).toContain('"E-SIGNED FORMS"');
    expect(out).toContain("# First matching type wins");
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) {
      expect(r.config.timezone).toBe("America/Chicago");
      expect(r.config.event_types[0].publish).toMatchObject({ mode: "lead_time", lead: "14d" });
      expect(r.config.access.viewers).toEqual(["mentor@team3467.org"]);
    }
  });

  it("writes an emptied list as [] where deleting the key would bring a default back", () => {
    const withSlip = editYaml(TEST_CONFIG_YAML, (doc) => {
      setPath(doc, ["event_types", 0, "permission_slip"], { required: true, deadline_before: "7d", reminders: [{ before: "3d" }] });
      setPath(doc, ["purchases", "accounts"], ["WHS"]);
    });
    const out = editYaml(withSlip, (doc) => {
      setPath(doc, ["event_types", 0, "permission_slip", "reminders"], []);
      setPath(doc, ["purchases", "accounts"], []);
      setPath(doc, ["purchases", "tags"], []);
      setPath(doc, ["purchases", "other_stores"], []);
    });
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) {
      expect(r.config.event_types[0].permission_slip?.reminders).toEqual([]);
      expect(r.config.purchases.accounts).toEqual([]);
      expect(r.config.purchases.tags).toEqual([]);
      expect(r.config.purchases.other_stores).toEqual([]);
    }
  });

  it("deletes optional keys for empty values and keeps flow style for new lists", () => {
    const out = editYaml(TEST_CONFIG_YAML, (doc) => {
      setPath(doc, ["event_types", 0, "audience"], undefined);
      setPath(doc, ["event_types", 1, "blackout"], { title_contains: ["NO 3467 Meeting"] });
      setPath(doc, ["event_types", 1, "all_day_hours_per_day"], 6);
      setPath(doc, ["event_types", 0, "match", "title_contains"], ["competition", "regional"]);
    });
    expect(out).toContain("match: { title_contains: [ competition, regional ] }");
    const raw = readRaw(out).raw;
    expect(raw.event_types[0].audience).toBeUndefined();
    expect(raw.event_types[1].blackout).toEqual({ title_contains: ["NO 3467 Meeting"] });
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) expect(r.config.event_types[1].all_day_hours_per_day).toBe(6);
  });

  it("reorders, removes and adds event types", () => {
    const moved = editYaml(TEST_CONFIG_YAML, (doc) => moveItem(doc, ["event_types"], 1, 0));
    expect(readRaw(moved).raw.event_types.map((t: any) => t.id)).toEqual(["meeting", "competition"]);
    const added = editYaml(moved, (doc) =>
      appendItem(doc, ["event_types"], { id: "outreach", match: { title_contains: ["outreach"] }, channel: "C0OUT", publish: { mode: "lead_time", lead: "7d", at: "09:00" } }),
    );
    const removed = editYaml(added, (doc) => removeItem(doc, ["event_types"], 1));
    expect(readRaw(removed).raw.event_types.map((t: any) => t.id)).toEqual(["meeting", "outreach"]);
    expect(parseConfigYaml(removed).ok).toBe(true);
  });

  it("reports YAML syntax errors instead of editing", () => {
    expect(readRaw("a: [").error).toBeTruthy();
    expect(() => editYaml("a: [", (doc) => setPath(doc, ["a"], 1))).toThrow();
  });
});

describe("transport settings helpers", () => {
  it("picks ids that aren't taken", () => {
    expect(uniqueId("bus", [])).toBe("bus");
    expect(uniqueId("bus", [{ id: "bus" }, { id: "bus2" }])).toBe("bus3");
    expect(uniqueId("rule", ["rule"])).toBe("rule2");
  });

  it("toggles list items and keeps the given order", () => {
    const order = ["team_bus", "carpool", "drive_self"];
    expect(toggleIn(["drive_self"], "team_bus", true, order)).toEqual(["team_bus", "drive_self"]);
    expect(toggleIn(["team_bus", "drive_self"], "team_bus", false, order)).toEqual(["drive_self"]);
    expect(toggleIn(undefined, "x", true)).toEqual(["x"]);
  });

  it("reads hub app switches like appEnabled()", () => {
    const off = new Set(["transport"]);
    expect(rawAppEnabled({}, "transport", off)).toBe(false);
    expect(rawAppEnabled({}, "attendance", off)).toBe(true);
    expect(rawAppEnabled({ hub: { apps: { transport: {} } } }, "transport", off)).toBe(true);
    expect(rawAppEnabled({ hub: { apps: { transport: { enabled: false } } } }, "transport", off)).toBe(false);
  });

  it("adds transport templates and rules that validate, keeping comments", () => {
    const out = editYaml(REPO_YAML, (doc) => {
      setPath(doc, ["hub", "apps", "transport", "enabled"], true);
      const raw = doc.toJS();
      appendItem(doc, ["transport", "pickup_locations"], newPickupLocation(raw.transport.pickup_locations));
      appendItem(doc, ["transport", "bus_templates"], newBusTemplate(raw.transport.bus_templates, "pickup"));
      appendItem(doc, ["transport", "rules"], newTransportRule(raw.transport.rules));
      setPath(doc, ["transport", "rules", 1, "buses"], ["bus"]);
      setPath(doc, ["access", "admins"], ["admin@team3467.org"]); // the repo copy keeps people lists empty
      setPath(doc, ["transport", "coordinators"], ["admin@team3467.org"]); // coordinators must be on the access list
    });
    expect(out).toContain("# Windup Transport");
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) {
      expect(r.config.hub.apps.transport.enabled).toBe(true);
      expect(r.config.transport.bus_templates.map((b) => b.id)).toContain("bus");
      expect(r.config.transport.rules[1]).toMatchObject({ id: "rule", buses: ["bus"] });
      expect(r.config.transport.coordinators).toEqual(["admin@team3467.org"]);
    }
  });

  it("adds a transport block to a config that has none", () => {
    const out = editYaml(TEST_CONFIG_YAML, (doc) => {
      appendItem(doc, ["transport", "pickup_locations"], newPickupLocation([]));
      appendItem(doc, ["transport", "bus_templates"], newBusTemplate([], "pickup"));
    });
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) expect(r.config.transport.bus_templates[0].depart.location).toBe("pickup");
  });
});

describe("transport daily shuttle settings", () => {
  it("fills daily shuttle defaults and checks times", () => {
    expect(dailyShuttleOf({})).toEqual({ ...DAILY_SHUTTLE_DEFAULTS });
    expect(dailyShuttleOf({ daily_shuttle: { enabled: true, from: "Hotel" } })).toMatchObject({ enabled: true, from: "Hotel", depart_at: "07:30" });
    expect(validTimeOfDay("07:30")).toBe(true);
    expect(validTimeOfDay("")).toBe(true);
    expect(validTimeOfDay("7:30")).toBe(false);
    expect(validTimeOfDay("24:00")).toBe(false);
  });

  it("new rules with a daily shuttle validate", () => {
    const out = editYaml(REPO_YAML, (doc) => {
      const raw = doc.toJS();
      appendItem(doc, ["transport", "rules"], newTransportRule(raw.transport.rules));
      const i = raw.transport.rules.length;
      setPath(doc, ["transport", "rules", i, "daily_shuttle", "enabled"], true);
      setPath(doc, ["transport", "rules", i, "daily_shuttle", "from"], "Hampton Inn");
    });
    const r = parseConfigYaml(out);
    expect(r.ok ? [] : r.errors).toEqual([]);
    if (r.ok) expect(r.config.transport.rules.at(-1)?.daily_shuttle).toMatchObject({ enabled: true, from: "Hampton Inn", capacity: 30 });
  });
});

const person = (userId: string, name: string, extra: Partial<PersonRef> = {}): PersonRef => ({ userId, name, avatarUrl: null, slip: "verified", ...extra });
const vehicle = (extra: Partial<VehicleDto> = {}): VehicleDto => ({
  id: 1,
  kind: "bus",
  label: "Bus 1",
  leg: "both",
  capacity: 30,
  departAt: null,
  returnAt: null,
  departLocation: null,
  notes: null,
  templateId: null,
  status: "open",
  driverKind: null,
  driverName: null,
  driverPhone: null,
  driverUserId: null,
  offeredBy: null,
  chaperones: [],
  chaperoneMin: 1,
  chaperoneMax: 1,
  riders: { to: [], from: [] },
  seatsLeft: { to: 30, from: 30 },
  ...extra,
});

describe("transport dashboard helpers", () => {
  it("labels and sorts daily shuttles", () => {
    expect(isShuttle({ kind: "shuttle" })).toBe(true);
    expect(kindLabel({ kind: "shuttle" })).toBe("Daily shuttle");
    expect(kindLabel({ kind: "car", driverKind: "student" })).toBe("Student driver");
    const list = sortShuttles([
      { label: "Shuttle", serviceDate: "2026-03-15" },
      { label: "Shuttle", serviceDate: "2026-03-14" },
    ]);
    expect(list.map((x) => x.serviceDate)).toEqual(["2026-03-14", "2026-03-15"]);
    expect(fmtServiceDate("2026-03-14")).toBe("Sat, Mar 14");
  });

  it("picks the roll call leg", () => {
    expect(rollCallLeg({ kind: "shuttle", leg: "both" }, "to")).toBe("day");
    expect(rollCallLeg({ kind: "bus", leg: "both" }, "from")).toBe("from");
    expect(rollCallLeg({ kind: "car", leg: "from" }, "to")).toBe("from");
    expect(rollCallLeg({ kind: "bus", leg: "both" }, null)).toBe("to");
  });

  it("counts boarded riders and orders the roll call", () => {
    const v = vehicle({ riders: { to: [person("a", "Ann"), person("b", "Bob")], from: [] }, boarded: { to: ["a", "gone"] } });
    expect(boardedCount(v, "to")).toBe(1);
    expect(boardedCount(vehicle(), "to")).toBeNull();
    const rc: RollCall = {
      event: {} as RollCall["event"],
      vehicle: v,
      leg: "to",
      riders: [
        { ...person("a", "Ann"), onBoard: true, boardedAt: 1, boardedBy: "m@x" },
        { ...person("c", "Cal"), onBoard: false, boardedAt: null, boardedBy: null },
        { ...person("b", "Bob"), onBoard: false, boardedAt: null, boardedBy: null },
      ],
      onBoard: 1,
      missing: 2,
    };
    expect(rollCallOrder(rc.riders).map((r) => r.name)).toEqual(["Bob", "Cal", "Ann"]);
    expect(rollCallSummary(rc)).toBe("1 of 3 on board · 2 missing");
    const next = applyBoarding(applyBoarding(rc, "b", true, "me", 5), "c", true);
    expect(next).toMatchObject({ onBoard: 3, missing: 0 });
    expect(next.riders.find((r) => r.userId === "b")).toMatchObject({ boardedAt: 5, boardedBy: "me" });
    expect(rollCallSummary(next)).toBe("All 3 on board");
    expect(rollCallSummary({ riders: [], onBoard: 0, missing: 0 })).toBe("No riders");
  });

  it("groups people by pickup spot only when someone has one", () => {
    const locs = [
      { id: "whs", name: "Windham High" },
      { id: "park", name: "Park and ride" },
    ];
    expect(groupByPickup([person("a", "Ann")], locs)).toBeNull();
    const g = groupByPickup([person("a", "Ann"), person("b", "Bob", { pickup: "park" }), person("c", "Cal", { pickup: "whs" }), person("d", "Dee", { pickup: "old" })], locs)!;
    expect(g.map((x) => x.label)).toEqual(["Windham High", "Park and ride", "old", "No pickup spot set"]);
    expect(g[3].people.map((p) => p.name)).toEqual(["Ann"]);
  });

  it("lists only untracked events no rule caught", () => {
    const items = [
      { title: "A", startAt: 1, allDay: false, ruleId: null, tracked: false, calendarId: "c", gcalEventId: "1" },
      { title: "B", startAt: 1, allDay: false, ruleId: "comp", tracked: true, calendarId: "c", gcalEventId: "2" },
      { title: "C", startAt: 1, allDay: false, ruleId: null, tracked: true, calendarId: "c", gcalEventId: "3" },
      { title: "D", startAt: 1, allDay: false, ruleId: null, tracked: false },
    ];
    expect(trackable(items).map((i) => i.title)).toEqual(["A"]);
  });

  it("builds the mileage CSV link with an inclusive end day", () => {
    const start = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
    expect(mileageCsvUrl("2026-01-01", "2026-01-31", start)).toBe(`/api/transport/mileage.csv?from=${start("2026-01-01")}&to=${start("2026-02-01") - 1}`);
    expect(mileageCsvUrl("", "", start)).toBe("/api/transport/mileage.csv");
  });

  it("parses miles, phones and hidden slips", () => {
    expect(parseMiles("")).toBeNull();
    expect(parseMiles(" 42.46 ")).toBe(42.5);
    expect(parseMiles("-1")).toBeNaN();
    expect(parseMiles("abc")).toBeNaN();
    expect(telHref("(207) 555-0100")).toBe("tel:2075550100");
    expect(telHref("+1 207 555 0100")).toBe("tel:+12075550100");
    expect(telHref("ask Bob")).toBeNull();
    expect(showSlip("hidden")).toBe(false);
    expect(showSlip("missing")).toBe(true);
  });
});
