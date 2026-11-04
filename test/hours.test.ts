import { describe, it, expect } from "vitest";
import { DateTime } from "luxon";
import { creditedHours } from "../src/lib/hours";
import { testConfig } from "./helpers/config";

const tz = "America/New_York";
const at = (iso: string) => DateTime.fromISO(iso, { zone: tz }).toMillis();

describe("creditedHours", () => {
  const cfg = testConfig();

  it("uses scheduled duration for timed events", () => {
    expect(creditedHours(cfg, { type_id: "meeting", start_at: at("2026-11-10T18:00"), end_at: at("2026-11-10T20:30"), all_day: 0 })).toBe(2.5);
  });

  it("uses hours-per-day for all-day events (default 8), across DST", () => {
    // 3-day event, end date exclusive, spanning the Nov 1 2026 DST change
    expect(creditedHours(cfg, { type_id: "competition", start_at: at("2026-10-31T00:00"), end_at: at("2026-11-03T00:00"), all_day: 1 })).toBe(24);
    expect(creditedHours(cfg, { type_id: "competition", start_at: at("2027-03-06T00:00"), end_at: at("2027-03-07T00:00"), all_day: 1 })).toBe(8);
  });

  it("credits 0 for unknown types or types that don't count", () => {
    expect(creditedHours(cfg, { type_id: "nope", start_at: 0, end_at: 3_600_000, all_day: 0 })).toBe(0);
    const c2 = { ...cfg, event_types: cfg.event_types.map((t) => ({ ...t, counts_for_hours: false })) };
    expect(creditedHours(c2, { type_id: "meeting", start_at: 0, end_at: 3_600_000, all_day: 0 })).toBe(0);
  });
});
