import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/slips/index", () => ({
  SLIP_UPLOAD_ACTION: "slip_upload",
  SLIP_MODAL_CALLBACK: "slip_upload_modal",
  promptForSlip: vi.fn(async () => {}),
  openSlipModal: vi.fn(async () => {}),
  handleSlipSubmission: vi.fn(async () => null),
  runSlipReminders: vi.fn(async () => {}),
}));

import * as slips from "../src/slips/index";
import { slackRoutes } from "../src/slack/routes";
import { publishEvent, refreshEventMessage, announceCancellation } from "../src/slack/publish";
import { getExpectedResponders } from "../src/slack/roster";
import { runRsvpReminders, refreshRoster } from "../src/slack/jobs";
import { drainDmOutbox } from "../src/slack/outbox";
import { hmacHex } from "../src/lib/crypto";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";

interface Call {
  method: string;
  body: any;
}

/** Stub global fetch as the Slack API; records calls. */
function mockSlack(handlers: Record<string, (body: any) => Record<string, unknown>> = {}) {
  const calls: Call[] = [];
  let ts = 1000;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: any) => {
      const url = new URL(String(input));
      if (url.host !== "slack.com") {
        calls.push({ method: "response_url", body: JSON.parse(init.body) });
        return new Response("ok");
      }
      const method = url.pathname.replace("/api/", "");
      const body = init?.body ? JSON.parse(init.body) : Object.fromEntries(url.searchParams);
      calls.push({ method, body });
      let extra: Record<string, unknown> = {};
      if (handlers[method]) extra = handlers[method](body);
      else if (method === "chat.postMessage") extra = { ts: `${++ts}.0001`, channel: body.channel };
      else if (method === "conversations.open") extra = { channel: { id: `D_${body.users}` } };
      else if (method === "users.info") extra = { user: { id: body.user, name: `name_${body.user}`, profile: { display_name: "Disp" } } };
      return Response.json({ ok: true, ...extra });
    }),
  );
  return calls;
}

const of = (calls: Call[], m: string) => calls.filter((c) => c.method === m);

async function seedRoster(env: any) {
  const now = Date.now();
  for (const [g, u] of [
    ["S_STUDENTS", "U1"],
    ["S_STUDENTS", "U2"],
    ["S_STUDENTS", "U3"],
    ["S_STUDENTS", "U_EXCLUDED"],
    ["S_STUDENTS", "UBOT"],
    ["S_STUDENTS", "UGONE"],
    ["S_TRAVEL", "U1"],
    ["S_TRAVEL", "U5"],
  ]) {
    await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES (?1, ?2)").bind(g, u).run();
  }
  await env.DB.prepare("INSERT INTO slack_users (user_id, name, is_bot, deleted, updated_at) VALUES ('UBOT','bot',1,0,?1), ('UGONE','gone',0,1,?1), ('U1','one',0,0,?1)")
    .bind(now)
    .run();
}

function fakeCtx() {
  const promises: Promise<unknown>[] = [];
  return { promises, ctx: { waitUntil: (p: Promise<unknown>) => promises.push(p), passThroughOnException() {} } as any };
}

async function signedRequest(payload: unknown, opts: { ts?: number; secret?: string } = {}) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = `v0=${await hmacHex(opts.secret ?? "test-signing-secret", `v0:${ts}:${body}`)}`;
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": sig },
    body,
  };
}

const click = (eventId: string, action: string, channel = "C0MEETING", user = "U2") => ({
  type: "block_actions",
  user: { id: user },
  channel: { id: channel },
  container: { channel_id: channel, message_ts: "1.1" },
  response_url: "https://hooks.slack.com/actions/T/1/abc",
  trigger_id: "trig",
  actions: [{ action_id: action, value: eventId }],
});

let env: any;
beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
  await seedRoster(env);
  vi.mocked(slips.promptForSlip).mockClear();
  vi.mocked(slips.openSlipModal).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("roster", () => {
  it("getExpectedResponders excludes config-excluded, bots and deleted users and dedupes groups", async () => {
    const cfg = testConfig();
    expect(await getExpectedResponders(env, cfg, "meeting")).toEqual(["U1", "U2", "U3"]);
    expect(await getExpectedResponders(env, cfg, "competition")).toEqual(["U1", "U2", "U3", "U5"]);
    expect(await getExpectedResponders(env, cfg, "nope")).toEqual([]);
  });

  it("refreshRoster upserts users/groups and replaces members", async () => {
    const calls = mockSlack({
      "users.list": () => ({
        members: [
          { id: "U1", name: "one", real_name: "One Person", profile: { display_name: "Uno", email: "1@x.org", image_72: "https://img/1" } },
          { id: "U9", name: "nine", is_bot: true, profile: {} },
        ],
      }),
      "usergroups.list": () => ({ usergroups: [{ id: "S_STUDENTS", handle: "students", name: "Students" }] }),
      "usergroups.users.list": (b) => ({ users: b.usergroup === "S_STUDENTS" ? ["U1", "U7"] : ["U8"] }),
    });
    await refreshRoster(env, new Date());
    expect(of(calls, "usergroups.users.list").map((c) => c.body.usergroup).sort()).toEqual(["S_STUDENTS", "S_TRAVEL"]);
    const members = (await env.DB.prepare("SELECT usergroup_id, user_id FROM usergroup_members ORDER BY 1, 2").all()).results;
    expect(members).toEqual([
      { usergroup_id: "S_STUDENTS", user_id: "U1" },
      { usergroup_id: "S_STUDENTS", user_id: "U7" },
      { usergroup_id: "S_TRAVEL", user_id: "U8" },
    ]);
    const u1 = await env.DB.prepare("SELECT * FROM slack_users WHERE user_id = 'U1'").first();
    expect(u1).toMatchObject({ real_name: "One Person", display_name: "Uno", email: "1@x.org", avatar_url: "https://img/1", is_bot: 0 });
    expect(await env.DB.prepare("SELECT is_bot FROM slack_users WHERE user_id = 'U9'").first("is_bot")).toBe(1);
    expect(await env.DB.prepare("SELECT handle FROM usergroups WHERE id = 'S_STUDENTS'").first("handle")).toBe("students");
  });
});

describe("publish", () => {
  it("posts, stores ts, is idempotent, and reposts", async () => {
    const calls = mockSlack();
    const id = await insertEvent(env, { change_note: "Time changed" });
    await publishEvent(env, id);
    let ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    expect(ev).toMatchObject({ channel_id: "C0MEETING", message_ts: "1001.0001", change_note: null });
    expect(ev.published_at).toBeTypeOf("number");
    expect(ev.fingerprint).toBeTruthy();
    const post = of(calls, "chat.postMessage")[0].body;
    expect(post.channel).toBe("C0MEETING");
    expect(JSON.stringify([post.blocks, post.attachments])).toContain("No response yet: 3");
    // Title header on top, everything else inside a gold-barred attachment.
    expect(post.blocks.map((b: any) => b.type)).toEqual(["header"]);
    expect(post.attachments).toHaveLength(1);
    expect(post.attachments[0].color).toBe("#FFC000");

    await publishEvent(env, id);
    expect(of(calls, "chat.postMessage")).toHaveLength(1);

    const firstPublished = ev.published_at;
    await publishEvent(env, id, { repost: true });
    ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    expect(ev.message_ts).toBe("1002.0001");
    expect(ev.published_at).toBe(firstPublished);
    const upd = of(calls, "chat.update")[0].body;
    expect(upd.ts).toBe("1001.0001");
    expect(upd.text).toContain("reposted below");
    expect(JSON.stringify([upd.blocks, upd.attachments])).not.toContain("rsvp_attend");
  });

  it("skips cancelled events and refresh is a no-op when unpublished", async () => {
    const calls = mockSlack();
    const id = await insertEvent(env, { status: "cancelled" });
    await publishEvent(env, id);
    await refreshEventMessage(env, id);
    expect(calls).toHaveLength(0);
  });

  it("announceCancellation updates the post and DMs attendees", async () => {
    const calls = mockSlack();
    const id = await insertEvent(env, { channel_id: "C0MEETING", message_ts: "5.5", published_at: Date.now() });
    const now = Date.now();
    await env.DB.prepare("INSERT INTO responses VALUES (?1,'U1','attending',?2,?2), (?1,'U2','not_attending',?2,?2)").bind(id, now).run();
    expect(await announceCancellation(env, id)).toMatchObject({ dmed: 1, attending: 1 });
    const upd = of(calls, "chat.update")[0].body;
    expect(upd.blocks[0].text.text).toBe("❌ CANCELLED: Team meeting");
    // Queued, then sent by the outbox.
    expect(of(calls, "conversations.open")).toHaveLength(0);
    await drainDmOutbox(env);
    expect(of(calls, "conversations.open").map((c) => c.body.users)).toEqual(["U1"]);
    expect(of(calls, "chat.postMessage")[0].body.text).toMatch(/Team meeting.*has been cancelled/);
  });
});

describe("POST /slack/interactions", () => {
  it("rejects bad and stale signatures", async () => {
    mockSlack();
    const { ctx } = fakeCtx();
    const bad = await signedRequest({ type: "block_actions" }, { secret: "wrong" });
    expect((await slackRoutes.request("/interactions", bad, env, ctx)).status).toBe(401);
    const stale = await signedRequest({ type: "block_actions" }, { ts: Math.floor(Date.now() / 1000) - 600 });
    expect((await slackRoutes.request("/interactions", stale, env, ctx)).status).toBe(401);
  });

  it("records a channel click, refreshes the post and sends an ephemeral", async () => {
    const calls = mockSlack();
    const id = await insertEvent(env, { channel_id: "C0MEETING", message_ts: "7.7", published_at: Date.now() });
    const { ctx, promises } = fakeCtx();
    const res = await slackRoutes.request("/interactions", await signedRequest(click(id, "rsvp_attend")), env, ctx);
    expect(res.status).toBe(200);
    await Promise.all(promises);

    expect(await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = 'U2'").bind(id).first("status")).toBe("attending");
    expect(await env.DB.prepare("SELECT source FROM response_log WHERE event_id = ?1").bind(id).first("source")).toBe("channel");
    // unknown user was cached via users.info
    expect(of(calls, "users.info")).toHaveLength(1);
    expect(await env.DB.prepare("SELECT display_name FROM slack_users WHERE user_id = 'U2'").first("display_name")).toBe("Disp");
    const upd = of(calls, "chat.update")[0].body;
    expect(upd).toMatchObject({ channel: "C0MEETING", ts: "7.7" });
    expect(JSON.stringify([upd.blocks, upd.attachments])).toContain("Attending (1):* <@U2>");
    expect(JSON.stringify([upd.blocks, upd.attachments])).toContain("No response yet: 2");
    const eph = of(calls, "chat.postEphemeral")[0].body;
    expect(eph).toMatchObject({ channel: "C0MEETING", user: "U2" });
    expect(eph.text).toContain("You're marked as attending");
    expect(slips.promptForSlip).not.toHaveBeenCalled();
  });

  it("detects DM clicks, logs reminder_dm and replaces the DM via response_url", async () => {
    const calls = mockSlack();
    const id = await insertEvent(env, { channel_id: "C0MEETING", message_ts: "7.7", published_at: Date.now() });
    const { ctx, promises } = fakeCtx();
    await slackRoutes.request("/interactions", await signedRequest(click(id, "rsvp_decline", "D_U1", "U1")), env, ctx);
    await Promise.all(promises);
    expect(await env.DB.prepare("SELECT source FROM response_log WHERE event_id = ?1").bind(id).first("source")).toBe("reminder_dm");
    const r = of(calls, "response_url")[0].body;
    expect(r.replace_original).toBe(true);
    expect(r.text).toContain("Marked as not attending");
    expect(JSON.stringify(r.blocks)).toContain("rsvp_attend");
    expect(of(calls, "chat.postEphemeral")).toHaveLength(0);
    expect(of(calls, "chat.update")).toHaveLength(1);
  });

  it("tells the user when responses are locked", async () => {
    const calls = mockSlack();
    const start = Date.now() + 3_600_000; // competition locks 3d before
    const id = await insertEvent(env, { type_id: "competition", start_at: start, end_at: start + 3_600_000, channel_id: "C0COMPETE", message_ts: "8.8", published_at: Date.now() - 86_400_000 });
    const { ctx, promises } = fakeCtx();
    await slackRoutes.request("/interactions", await signedRequest(click(id, "rsvp_attend", "C0COMPETE")), env, ctx);
    await Promise.all(promises);
    expect(of(calls, "chat.postEphemeral")[0].body.text).toBe("🔒 Responses for this event are closed.");
    expect(of(calls, "chat.update")).toHaveLength(0);
    expect(await env.DB.prepare("SELECT rejected FROM response_log").first("rejected")).toBe(1);
  });

  it("prompts for a permission slip when attending a slip-required event", async () => {
    mockSlack();
    const start = Date.now() + 10 * 86_400_000;
    const id = await insertEvent(env, { type_id: "competition", title: "District event", start_at: start, end_at: start + 3_600_000, channel_id: "C0COMPETE", message_ts: "8.8", published_at: Date.now() });
    const { ctx, promises } = fakeCtx();
    await slackRoutes.request("/interactions", await signedRequest(click(id, "rsvp_attend", "C0COMPETE", "U1")), env, ctx);
    await Promise.all(promises);
    expect(slips.promptForSlip).toHaveBeenCalledWith(env, id, "U1");
  });

  it("routes slip upload button and modal submission", async () => {
    mockSlack();
    const { ctx, promises } = fakeCtx();
    const p = { ...click("ev9", "slip_upload"), trigger_id: "TRIG1" };
    expect((await slackRoutes.request("/interactions", await signedRequest(p), env, ctx)).status).toBe(200);
    await Promise.all(promises);
    expect(slips.openSlipModal).toHaveBeenCalledWith(env, "TRIG1", "ev9", "U2");

    vi.mocked(slips.handleSlipSubmission).mockResolvedValueOnce({ response_action: "errors", errors: { f: "x" } });
    const res = await slackRoutes.request("/interactions", await signedRequest({ type: "view_submission", user: { id: "U2" }, view: { callback_id: "slip_upload_modal" } }), env, ctx);
    expect(await res.json()).toEqual({ response_action: "errors", errors: { f: "x" } });

    const unknown = await slackRoutes.request("/interactions", await signedRequest({ type: "shortcut" }), env, ctx);
    expect(unknown.status).toBe(200);
  });
});

describe("runRsvpReminders", () => {
  it("DMs non-responders once per reminder", async () => {
    const calls = mockSlack();
    const now = Date.now();
    const start = now + 20 * 3_600_000; // 24h reminder due 4h ago
    const id = await insertEvent(env, { start_at: start, end_at: start + 3_600_000, channel_id: "C0MEETING", message_ts: "9.9", published_at: now - 2 * 86_400_000 });
    await env.DB.prepare("INSERT INTO responses VALUES (?1,'U1','attending',?2,?2)").bind(id, now).run();

    await runRsvpReminders(env, new Date(now));
    // The reminder run only queues the DMs; the outbox run sends them.
    expect(of(calls, "conversations.open")).toHaveLength(0);
    await drainDmOutbox(env);
    expect(of(calls, "conversations.open").map((c) => c.body.users)).toEqual(["U2", "U3"]);
    const dm = of(calls, "chat.postMessage")[0].body;
    expect(dm.channel).toBe("D_U2");
    expect(JSON.stringify(dm.blocks)).toContain("rsvp_decline");
    expect(await env.DB.prepare("SELECT reminder_key FROM reminders_sent WHERE event_id = ?1 AND kind = 'rsvp'").bind(id).first("reminder_key")).toBe("24h");

    await runRsvpReminders(env, new Date(now + 60_000));
    await drainDmOutbox(env);
    expect(of(calls, "chat.postMessage")).toHaveLength(2);
  });

  it("skips reminders that were due before the event was published, and unpublished events", async () => {
    const calls = mockSlack();
    const now = Date.now();
    const start = now + 20 * 3_600_000;
    await insertEvent(env, { start_at: start, end_at: start + 3_600_000, channel_id: "C0MEETING", message_ts: "9.9", published_at: now - 3_600_000 });
    await insertEvent(env, { start_at: start, end_at: start + 3_600_000 });
    await runRsvpReminders(env, new Date(now));
    expect(calls).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM reminders_sent").first("n")).toBe(0);
  });
});
