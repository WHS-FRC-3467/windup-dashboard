import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendItem, editYaml, moveItem, readRaw, removeItem, setPath } from "../dashboard/src/settings/yamlDoc";
import { newBusTemplate, newPickupLocation, newTransportRule, rawAppEnabled, toggleIn, uniqueId } from "../dashboard/src/settings/transportDefaults";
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
    expect(out).toContain("# Windham Watcher configuration.");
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
