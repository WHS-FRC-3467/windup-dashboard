import { describe, it, expect } from "vitest";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { matchEventType, typeMatches } from "../src/google/matching";
import { testConfig } from "./helpers/config";

function cfgFrom(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const YAML = `
calendars: [main@cal, travel@cal]
access: { admins: [a@b.org] }
event_types:
  - id: travel
    match: { title_contains: [trip], calendar: travel@cal }
    channel: C1
    publish: { mode: lead_time, lead: 7d, at: "09:00" }
  - id: competition
    match: { title_contains: [competition, district], title_excludes: [meeting], description_contains: ["#comp"] }
    channel: C2
    publish: { mode: lead_time, lead: 21d, at: "09:00" }
  - id: outreach
    match: { title_regex: "^outreach\\\\b" }
    channel: C3
    publish: { mode: lead_time, lead: 7d, at: "09:00" }
  - id: meeting
    match: { title_contains: [Meeting] }
    channel: C4
    publish: { mode: weekly, day: sunday, at: "18:00" }
`;

const ev = (title: string, description: string | null = null, calendarId = "main@cal") => ({ title, description, calendarId });

describe("matchEventType", () => {
  const cfg = cfgFrom(YAML);
  const id = (e: ReturnType<typeof ev>) => matchEventType(cfg, e)?.id ?? null;

  it("matches title_contains case-insensitively", () => {
    expect(id(ev("NE DISTRICT Event"))).toBe("competition");
    expect(id(ev("team meeting"))).toBe("meeting");
  });

  it("title_excludes skips the type, later types can still match", () => {
    expect(id(ev("District competition planning MEETING"))).toBe("meeting");
  });

  it("matches description_contains", () => {
    expect(id(ev("Saturday thing", "Bring snacks #COMP"))).toBe("competition");
    expect(id(ev("Saturday thing", null))).toBeNull();
  });

  it("matches title_regex case-insensitively", () => {
    expect(id(ev("Outreach at library"))).toBe("outreach");
    expect(id(ev("Library outreach"))).toBeNull();
  });

  it("honours calendar restriction", () => {
    expect(id(ev("Field trip", null, "travel@cal"))).toBe("travel");
    expect(id(ev("Field trip", null, "main@cal"))).toBeNull();
  });

  it("first matching type wins", () => {
    expect(id(ev("Competition meeting trip", null, "travel@cal"))).toBe("travel");
  });

  it("returns null for no match", () => {
    expect(id(ev("Lunch"))).toBeNull();
  });

  it("works with the shared test config", () => {
    const c = testConfig();
    expect(matchEventType(c, ev("District Event", null, "cal@test"))?.id).toBe("competition");
    expect(typeMatches(c.event_types[1], ev("Team Meeting", null, "cal@test"))).toBe(true);
  });
});
