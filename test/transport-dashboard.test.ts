import { describe, expect, it } from "vitest";
import type { PersonRef, RollCall, VehicleDto } from "../src/apps/transport/types";
import {
  FreshGate,
  legPlace,
  logActor,
  logSentence,
  offerNeedsApproval,
  restoreRider,
  seatFloor,
  seatProblem,
  waitlistCount,
  type TransportLogEntry,
} from "../dashboard/src/apps/transport/logic";

const person = (userId: string, name = userId): PersonRef => ({ userId, name, avatarUrl: null, slip: "hidden" });

describe("legPlace", () => {
  const event = { location: "Venue Arena", venueMapUrl: "https://maps.example/venue" };
  const car = { kind: "car" as const, departLocation: "School lot", departMapUrl: "https://maps.example/school" };
  it("cars and buses leave from the venue on the way home", () => {
    expect(legPlace(car, "from", event)).toEqual({ name: "Venue Arena", mapUrl: "https://maps.example/venue", venue: true });
    expect(legPlace({ ...car, kind: "bus" }, "from", event).name).toBe("Venue Arena");
  });
  it("the way there and daily shuttles use the pickup place", () => {
    expect(legPlace(car, "to", event)).toEqual({ name: "School lot", mapUrl: "https://maps.example/school", venue: false });
    expect(legPlace({ ...car, kind: "shuttle" }, "day", event).name).toBe("School lot");
  });
});

describe("seat limits for a student's car", () => {
  it("a new offer needs 1 to 12 seats", () => {
    const f = seatFloor(null);
    expect(f).toEqual({ min: 1, seated: 0 });
    expect(seatProblem("0", f)).toBe("Seats must be a whole number from 1 to 12.");
    expect(seatProblem("13", f)).toMatch(/1 to 12/);
    expect(seatProblem("2.5", f)).toMatch(/whole number/);
    expect(seatProblem("", f)).toMatch(/whole number/);
    expect(seatProblem("1", f)).toBeNull();
    expect(seatProblem("12", f)).toBeNull();
  });
  it("an edit can't go below the riders seated, not counting the student who offered it", () => {
    const car = {
      offeredBy: person("U1"),
      driverUserId: null,
      riders: { to: [person("U1"), person("U2"), person("U3")], from: [person("U1"), person("U2")] },
    } as Pick<VehicleDto, "riders" | "offeredBy" | "driverUserId">;
    expect(seatFloor(car)).toEqual({ min: 2, seated: 2 });
    expect(seatFloor(car, "from")).toEqual({ min: 1, seated: 1 });
    expect(seatProblem("1", seatFloor(car))).toBe("2 students already ride with you, so keep at least 2 seats.");
    expect(seatProblem("1", seatFloor(car, "from"))).toBeNull();
  });
  it("an empty car still needs 1 seat", () => {
    const car = { offeredBy: person("U1"), driverUserId: "U1", riders: { to: [person("U1")], from: [] } } as Pick<VehicleDto, "riders" | "offeredBy" | "driverUserId">;
    expect(seatFloor(car)).toEqual({ min: 1, seated: 0 });
    expect(seatProblem("0", seatFloor(car))).toBe("Seats must be a whole number from 1 to 12.");
  });
});

describe("offerNeedsApproval", () => {
  it("reads a boolean or a per-driver answer, and assumes yes otherwise", () => {
    expect(offerNeedsApproval({}, "parent")).toBe(true);
    expect(offerNeedsApproval({ offerNeedsApproval: false }, "parent")).toBe(false);
    expect(offerNeedsApproval({ offerNeedsApproval: { parent: false, student: true } }, "parent")).toBe(false);
    expect(offerNeedsApproval({ offerNeedsApproval: { parent: false, student: true } }, "student")).toBe(true);
  });
});

describe("waitlistCount", () => {
  it("counts a list of people or takes a number", () => {
    expect(waitlistCount({}, "to")).toBe(0);
    expect(waitlistCount({ waitlist: { to: [person("U1"), person("U2")], from: [] } }, "to")).toBe(2);
    expect(waitlistCount({ waitlist: { to: 3, from: 0 } }, "to")).toBe(3);
    expect(waitlistCount({ waitlist: { to: 3, from: 0 } }, "from")).toBe(0);
  });
});

describe("FreshGate (roll call)", () => {
  it("drops a poll that started before a toggle was saved, even if it returns after", () => {
    const g = new FreshGate();
    const poll = g.poll();
    const change = g.change();
    g.settle();
    expect(g.acceptChange(change)).toBe(true);
    expect(g.acceptPoll(poll)).toBe(false);
    expect(g.acceptPoll(g.poll())).toBe(true);
  });
  it("ignores polls while a toggle is in flight", () => {
    const g = new FreshGate();
    g.change();
    expect(g.acceptPoll(g.poll())).toBe(false);
  });
  it("only the latest of several toggles may show its answer", () => {
    const g = new FreshGate();
    const a = g.change();
    const b = g.change();
    g.settle();
    expect(g.acceptChange(a)).toBe(false); // b still in flight
    g.settle();
    expect(g.acceptChange(a)).toBe(false); // a is older than b
    expect(g.acceptChange(b)).toBe(true);
  });
  it("an older poll never replaces a newer one", () => {
    const g = new FreshGate();
    const p1 = g.poll();
    const p2 = g.poll();
    expect(g.acceptPoll(p2)).toBe(true);
    expect(g.acceptPoll(p1)).toBe(false);
  });
});

describe("restoreRider", () => {
  it("puts back one rider and recounts", () => {
    const row = (id: string, onBoard: boolean) => ({ ...person(id), onBoard, boardedAt: onBoard ? 1 : null, boardedBy: null });
    const before = { riders: [row("U1", false), row("U2", false)], onBoard: 0, missing: 2 } as unknown as RollCall;
    const now = { riders: [row("U1", true), row("U2", true)], onBoard: 2, missing: 0 } as unknown as RollCall;
    const r = restoreRider(now, before, "U1");
    expect(r.riders.map((x) => x.onBoard)).toEqual([false, true]);
    expect(r.onBoard).toBe(1);
    expect(r.missing).toBe(1);
  });
});

describe("transport log wording", () => {
  const labels = (id: number) => (id === 7 ? "Bus 1" : null);
  const entry = (action: string, detail: unknown, extra: Partial<TransportLogEntry> = {}): TransportLogEntry => ({
    id: 1,
    at: 0,
    action,
    actor: "mentor@example.org",
    user: { id: "U1", name: "Sam" },
    detail,
    ...extra,
  });
  it("words the common actions", () => {
    expect(logSentence(entry("signup", { leg: "to", mode: "team_bus", vehicleId: 7 }), labels)).toBe("Sam chose Bus 1 for getting there");
    expect(logSentence(entry("signup", { leg: "from", mode: "parent_dropoff", vehicleId: null }), labels)).toBe("Sam chose Parent drop-off / pick-up for getting home");
    expect(logSentence(entry("signup_removed", { legs: ["to", "from"] }), labels)).toBe("Sam's answer was cleared for getting there and getting home");
    expect(logSentence(entry("vehicle_added", { vehicleId: 99, kind: "car", label: "Kim's car" }, { user: null }), labels)).toBe("Kim's car was added");
    expect(logSentence(entry("vehicle_cancelled", { vehicleId: 7, riders: ["U1", "U2"] }, { user: null }), labels)).toBe("Bus 1 was cancelled (2 riders told)");
    expect(logSentence(entry("boarded", { vehicleId: 7, leg: "from" }), labels)).toBe("Sam marked on board Bus 1 for getting home");
    expect(logSentence(entry("event_settings", { locked: true }, { user: null }), labels)).toBe("Event settings: sign-ups closed");
    expect(logSentence(entry("miles_set", { vehicleId: 3, miles: null }, { user: null }), labels)).toBe("Miles for vehicle #3 cleared");
  });
  it("falls back to the action name", () => {
    expect(logSentence(entry("something_new", null), labels)).toBe("something_new");
  });
  it("names who did it", () => {
    expect(logActor({ actor: "system", user: null })).toBe("Automatic");
    expect(logActor({ actor: "U1", user: { id: "U1", name: "Sam" } })).toBe("Sam");
    expect(logActor({ actor: "mentor@example.org", user: { id: "U1", name: "Sam" } })).toBe("mentor@example.org");
  });
});
