import { describe, it, expect } from "vitest";
import { appForPath, legacyTarget } from "../dashboard/src/apps/paths";

const apps = [{ id: "attendance", base: "/attendance" }, { id: "transport", base: "/transport" }];

describe("hub shell paths", () => {
  it("finds the app that owns a path", () => {
    expect(appForPath(apps, "/attendance")?.id).toBe("attendance");
    expect(appForPath(apps, "/attendance/events/1")?.id).toBe("attendance");
    expect(appForPath(apps, "/transport/x")?.id).toBe("transport");
    expect(appForPath(apps, "/attendancex")).toBeUndefined();
    expect(appForPath(apps, "/")).toBeUndefined();
    expect(appForPath(apps, "/settings")).toBeUndefined();
  });

  it("maps pre-hub URLs under the app's base, keeping query and hash", () => {
    expect(legacyTarget("/attendance", "/events")).toBe("/attendance/events");
    expect(legacyTarget("/attendance", "/events/ev1/qr")).toBe("/attendance/events/ev1/qr");
    expect(legacyTarget("/attendance", "/activity", "?user=U1&event=e", "#x")).toBe("/attendance/activity?user=U1&event=e#x");
  });
});

import { parseConfigYaml } from "../src/config/schema";
import { TEST_CONFIG_YAML } from "./helpers/config";

describe("transport config validation", () => {
  it("requires coordinators to be on the dashboard access list", () => {
    const bad = parseConfigYaml(`${TEST_CONFIG_YAML}\ntransport:\n  coordinators: [nobody@team3467.org]\n`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.join()).toMatch(/must also be an admin or mentor/);
    expect(parseConfigYaml(`${TEST_CONFIG_YAML}\ntransport:\n  coordinators: [viewer@team3467.org]\n`).ok).toBe(true);
  });

  it("checks bus templates and rules reference things that exist", () => {
    const r = parseConfigYaml(
      `${TEST_CONFIG_YAML}\ntransport:\n  bus_templates:\n    - { id: b, capacity: 30, depart: { location: nowhere } }\n  rules:\n    - { id: r, match: { title_contains: [x] }, buses: [missing] }\n`,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join()).toMatch(/Unknown pickup location "nowhere"/);
      expect(r.errors.join()).toMatch(/Unknown bus template "missing"/);
    }
  });
});
