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
