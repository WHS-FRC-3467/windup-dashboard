import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/slack/publish", async (orig) => ({ ...(await orig<typeof import("../src/slack/publish")>()), refreshEventMessage: vi.fn(async () => {}) }));
vi.mock("../src/slips/index", async (orig) => ({ ...(await orig<typeof import("../src/slips/index")>()), promptForSlip: vi.fn(async () => {}) }));

import { Hono } from "hono";
import { refreshEventMessage } from "../src/slack/publish";
import { promptForSlip } from "../src/slips/index";
import { attendFromCheckin } from "../src/checkin/attend";
import { checkinRoutes } from "../src/checkin/routes";
import { makeScanTicket } from "../src/checkin/qr";
import { recordRsvp } from "../src/db/rsvp";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";

const HOUR = 3_600_000;
let env: any;

const status = (id: string, user: string) => env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2").bind(id, user).first("status");
const log = (id: string) => env.DB.prepare("SELECT action, previous, source, late, rejected FROM response_log WHERE event_id = ?1 ORDER BY id").bind(id).all().then((r: any) => r.results);

beforeEach(async () => {
  vi.clearAllMocks();
  env = makeEnv();
  await seedConfig(env);
});

describe("checking in implies attending", () => {
  it("marks a student with no answer as attending and runs the RSVP side effects", async () => {
    const start = Date.now() + HOUR;
    const id = await insertEvent(env, { start_at: start, end_at: start + 2 * HOUR });
    const followUp = await attendFromCheckin(env, id, "U1", Date.now());
    expect(await status(id, "U1")).toBe("attending");
    expect(await log(id)).toEqual([{ action: "attending", previous: null, source: "checkin", late: 0, rejected: 0 }]);
    await followUp!();
    expect(refreshEventMessage).toHaveBeenCalledWith(expect.anything(), id);
  });

  it("switches 'not attending' to attending, even after responses locked, and logs it as late", async () => {
    const start = Date.now() + HOUR;
    const id = await insertEvent(env, { type_id: "competition", start_at: start, end_at: start + 8 * HOUR });
    // Answered "not attending" while open (competitions lock 3 days before).
    await recordRsvp(env, testConfig(), id, "U2", "not_attending", "channel", start - 5 * 24 * HOUR);
    const followUp = await attendFromCheckin(env, id, "U2", start + HOUR);
    expect(await status(id, "U2")).toBe("attending");
    expect((await log(id)).at(-1)).toEqual({ action: "attending", previous: "not_attending", source: "checkin", late: 1, rejected: 0 });
    await followUp!();
    expect(promptForSlip).toHaveBeenCalledWith(expect.anything(), id, "U2"); // competitions need a slip
  });

  it("leaves students already marked attending alone", async () => {
    const id = await insertEvent(env);
    await recordRsvp(env, testConfig(), id, "U3", "attending", "channel");
    expect(await attendFromCheckin(env, id, "U3", Date.now())).toBeNull();
    expect(await log(id)).toHaveLength(1);
  });

  it("happens when a student checks in with the QR code", async () => {
    const start = Date.now() - 10 * 60_000;
    const id = await insertEvent(env, { start_at: start, end_at: start + 2 * HOUR });
    const app = new Hono<any>();
    app.route("/checkin", checkinRoutes);
    const sid = "sess_qr_attend";
    await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'slack', 'U4', 'Sam', ?2, ?3)")
      .bind(sid, Date.now(), Date.now() + HOUR)
      .run();
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, updated_at) VALUES ('U4', 'Sam', 0)").run();
    const ticket = await makeScanTicket(env, id, Date.now(), "this-browser");
    const res = await app.request(`/checkin/complete?ticket=${encodeURIComponent(ticket)}`, { headers: { cookie: `att_student=${sid}; att_scan=this-browser` } }, env);
    expect(await res.text()).toContain("Checked in!");
    expect(await status(id, "U4")).toBe("attending");
  });
});
