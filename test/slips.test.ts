import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig } from "./helpers/config";
import { drainDmOutbox } from "../src/slack/outbox";

vi.mock("../src/google/auth", () => ({
  SCOPES: { drive: "https://www.googleapis.com/auth/drive", calendarRead: "x" },
  googleFetch: async (_env: unknown, _scopes: string[], url: string, init: RequestInit = {}) => fetch(url, init),
}));

import {
  handleSlipSubmission,
  notifySlipVerified,
  openSlipModal,
  promptForSlip,
  runSlipReminders,
  SLIP_MODAL_CALLBACK,
  SLIP_UPLOAD_ACTION,
} from "../src/slips/index";

const DAY = 86_400_000;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

interface Dm {
  user: string;
  text: string;
  blocks?: any[];
}

/** Fake Slack + Drive. Returns recorded DMs, uploads and views. */
function fakeWorld(opts: { uploadFails?: boolean } = {}) {
  const dms: Dm[] = [];
  const uploads: string[] = [];
  const views: any[] = [];
  let fileN = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      if (url === "https://slack.com/api/conversations.open") return json({ ok: true, channel: { id: `D_${JSON.parse(body).users}` } });
      if (url === "https://slack.com/api/chat.postMessage") {
        const b = JSON.parse(body);
        dms.push({ user: b.channel.replace(/^D_/, ""), text: b.text, blocks: b.blocks });
        return json({ ok: true, ts: "1.1", channel: b.channel });
      }
      if (url === "https://slack.com/api/views.open") {
        views.push(JSON.parse(body));
        return json({ ok: true, view: { id: "V1" } });
      }
      if (url.startsWith("https://slack.com/api/users.info")) return json({ ok: true, user: { id: "U1", name: "sam", profile: { real_name: "Sam Student" } } });
      if (url.startsWith("https://files.slack.com/")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer xoxb-test");
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) return json({ files: [] });
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?supportsAllDrives")) return json({ id: "FOLDER1" });
      if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files")) {
        if (opts.uploadFails) return json({ error: { message: "nope" } }, 403);
        const text = new TextDecoder().decode(init!.body as Uint8Array);
        uploads.push(JSON.parse(/\{"name".*?\}/.exec(text)![0]).name);
        return json({ id: `FILE${++fileN}` });
      }
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
  return { dms, uploads, views };
}

function fakeCtx() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any, flush: () => Promise.all(pending) };
}

function submission(eventId: string, files: any[]) {
  return {
    type: "view_submission",
    user: { id: "U1", name: "sam" },
    view: {
      callback_id: SLIP_MODAL_CALLBACK,
      private_metadata: JSON.stringify({ eventId }),
      state: { values: { slip_files: { files: { type: "file_input", files } } } },
    },
  };
}

const file = (id: string, name: string) => ({
  id,
  name,
  mimetype: "image/jpeg",
  filetype: "jpg",
  url_private: `https://files.slack.com/files-pri/T-${id}/${name}`,
  url_private_download: `https://files.slack.com/files-pri/T-${id}/download/${name}`,
});

describe("permission slips", () => {
  let env: any;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function competition(over: Record<string, unknown> = {}) {
    const start = Date.now() + 20 * DAY;
    return insertEvent(env, { type_id: "competition", title: "District Event", start_at: start, end_at: start + DAY, ...over });
  }

  it("rejects a submission without files", async () => {
    const id = await competition();
    const { ctx } = fakeCtx();
    expect(await handleSlipSubmission(env, ctx, submission(id, []))).toEqual({
      response_action: "errors",
      errors: { slip_files: "Please add at least one photo" },
    });
  });

  it("uploads to Drive, records the slip and DMs the student", async () => {
    const id = await competition();
    const world = fakeWorld();
    const { ctx, flush } = fakeCtx();
    expect(await handleSlipSubmission(env, ctx, submission(id, [file("F1", "IMG_1.JPG"), file("F2", "scan.png")]))).toBeNull();
    await flush();

    expect(world.uploads).toHaveLength(2);
    expect(world.uploads[0]).toMatch(/^Sam Student - \d{4}-\d{2}-\d{2} \(1\/2\)\.jpg$/);
    expect(world.uploads[1]).toMatch(/\(2\/2\)\.png$/);
    const slip = await env.DB.prepare("SELECT status, drive_file_ids, submitted_at, note FROM slips WHERE event_id = ?1 AND user_id = 'U1'").bind(id).first();
    expect(slip.status).toBe("submitted");
    expect(JSON.parse(slip.drive_file_ids)).toEqual(["FILE1", "FILE2"]);
    expect(slip.submitted_at).toBeGreaterThan(0);
    expect(await env.DB.prepare("SELECT slip_folder_id FROM events WHERE id = ?1").bind(id).first("slip_folder_id")).toBe("FOLDER1");
    expect(world.dms).toEqual([{ user: "U1", text: "✅ Got your permission slip for District Event (2 photos). A mentor will verify it." }]);
  });

  it("appends files when resubmitting after a rejection and clears the note", async () => {
    const id = await competition({ slip_folder_id: "FOLDER0" });
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, drive_file_ids, note, updated_at) VALUES (?1, 'U1', 'rejected', '[\"OLD\"]', 'blurry', 1)")
      .bind(id)
      .run();
    fakeWorld();
    const { ctx, flush } = fakeCtx();
    await handleSlipSubmission(env, ctx, submission(id, [file("F1", "a.jpg")]));
    await flush();
    const slip = await env.DB.prepare("SELECT status, drive_file_ids, note FROM slips WHERE event_id = ?1").bind(id).first();
    expect(slip).toEqual({ status: "submitted", drive_file_ids: '["OLD","FILE1"]', note: null });
  });

  it("DMs a failure message when the upload fails", async () => {
    const id = await competition();
    const world = fakeWorld({ uploadFails: true });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, flush } = fakeCtx();
    await handleSlipSubmission(env, ctx, submission(id, [file("F1", "a.jpg")]));
    await flush();
    expect(world.dms[0].text).toMatch(/^⚠️ Upload failed.*paper copy/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM slips").first("n")).toBe(0);
    err.mockRestore();
  });

  it("refuses a file over the size limit before downloading it, and tells the student why", async () => {
    const id = await competition();
    const world = fakeWorld();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, flush } = fakeCtx();
    await handleSlipSubmission(env, ctx, submission(id, [{ ...file("F1", "scan.pdf"), size: 300 * 1024 * 1024 }]));
    await flush();
    expect(world.dms[0].text).toMatch(/too big.*20 MB.*paper copy/);
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).startsWith("https://files.slack.com/"))).toBe(false);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM slips").first("n")).toBe(0);
    err.mockRestore();
  });

  it("prompts only when a slip is required and missing, including the rejection note", async () => {
    const id = await competition();
    const meeting = await insertEvent(env);
    const world = fakeWorld();
    await promptForSlip(env, meeting, "U1");
    expect(world.dms).toHaveLength(0);

    await promptForSlip(env, id, "U1");
    expect(world.dms).toHaveLength(1);
    expect(world.dms[0].text).toMatch(/^📝 District Event needs a signed permission slip by .+\. Take clear photos/);
    const button = world.dms[0].blocks![1].elements[0];
    expect(button).toMatchObject({ action_id: SLIP_UPLOAD_ACTION, value: id });

    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, note, updated_at) VALUES (?1, 'U1', 'rejected', 'Page 2 missing', 1)").bind(id).run();
    await promptForSlip(env, id, "U1");
    expect(world.dms[1].text).toContain("Page 2 missing");

    await env.DB.prepare("UPDATE slips SET status = 'submitted'").run();
    await promptForSlip(env, id, "U1");
    expect(world.dms).toHaveLength(2);
  });

  it("opens the upload modal", async () => {
    const id = await competition();
    const world = fakeWorld();
    await openSlipModal(env, "TRIGGER", id, "U1");
    const v = world.views[0];
    expect(v.trigger_id).toBe("TRIGGER");
    expect(v.view.callback_id).toBe(SLIP_MODAL_CALLBACK);
    expect(JSON.parse(v.view.private_metadata)).toEqual({ eventId: id });
    expect(v.view.title.text).toBe("Permission slip");
    expect(v.view.submit.text).toBe("Upload");
    const input = v.view.blocks.find((b: any) => b.block_id === "slip_files");
    expect(input.element).toEqual({ type: "file_input", action_id: "files", filetypes: ["jpg", "jpeg", "png", "heic", "pdf"], max_files: 10 });
  });

  it("sends each slip reminder once, only to attendees without a submitted/verified slip", async () => {
    // competition: deadline 7d before start, reminder 3d before deadline => start - 10d
    const now = Date.now();
    const start = now + 9 * DAY; // reminder time was 1 day ago
    const id = await competition({ start_at: start, end_at: start + DAY, published_at: now - 5 * DAY });
    // Published after the reminder time: skipped.
    const late = await competition({ start_at: start, end_at: start + DAY, published_at: now - 1000 });
    // Unpublished: skipped.
    await competition({ start_at: start, end_at: start + DAY });
    const add = (ev: string, u: string, status: string) =>
      env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, 1, 1)").bind(ev, u, status).run();
    await add(id, "U1", "attending");
    await add(id, "U2", "attending");
    await add(id, "U3", "not_attending");
    await add(id, "U4", "attending");
    await add(id, "U5", "attending");
    await add(late, "U1", "attending");
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U2', 'submitted', 1), (?1, 'U5', 'verified', 1)").bind(id).run();
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, note, updated_at) VALUES (?1, 'U4', 'rejected', 'unsigned', 1)").bind(id).run();

    const world = fakeWorld();
    await runSlipReminders(env, new Date(now));
    await runSlipReminders(env, new Date(now + 5 * 60_000));
    await drainDmOutbox(env);
    expect(world.dms.map((d) => d.user).sort()).toEqual(["U1", "U4"]);
    expect(world.dms.every((d) => d.text.startsWith("Reminder: 📝 District Event"))).toBe(true);
    expect(world.dms.find((d) => d.user === "U4")!.text).toContain("unsigned");
    expect(await env.DB.prepare("SELECT event_id, kind, reminder_key FROM reminders_sent").all().then((r: any) => r.results)).toEqual([
      { event_id: id, kind: "slip", reminder_key: "3d" },
    ]);
  });

  it("does not remind before the reminder time", async () => {
    const now = Date.now();
    const start = now + 15 * DAY;
    const id = await competition({ start_at: start, end_at: start + DAY, published_at: now - DAY });
    await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U1', 'attending', 1, 1)").bind(id).run();
    const world = fakeWorld();
    await runSlipReminders(env, new Date(now));
    expect(world.dms).toHaveLength(0);
  });
});

describe("notifySlipVerified", () => {
  let env: any;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function slip(eventId: string, status: string, files: string[] | null) {
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, drive_file_ids, updated_at) VALUES (?1, 'U1', ?2, ?3, 0)")
      .bind(eventId, status, files ? JSON.stringify(files) : null)
      .run();
  }

  it("DMs the student that an uploaded slip was verified", async () => {
    const w = fakeWorld();
    const id = await insertEvent(env, { type_id: "competition", title: "River Rage", start_at: Date.now() + 10 * DAY, end_at: Date.now() + 11 * DAY });
    await slip(id, "verified", ["FILE1"]);
    expect(await notifySlipVerified(env, id, "U1")).toBe(true);
    expect(w.dms).toHaveLength(1);
    expect(w.dms[0].user).toBe("U1");
    expect(w.dms[0].text).toMatch(/permission slip for River Rage .* has been verified/);
  });

  it("uses paper-slip wording when there are no uploaded photos", async () => {
    const w = fakeWorld();
    const id = await insertEvent(env, { type_id: "competition", title: "District", start_at: Date.now() + 10 * DAY, end_at: Date.now() + 11 * DAY });
    await slip(id, "verified", null);
    await notifySlipVerified(env, id, "U1");
    expect(w.dms[0].text).toMatch(/received your paper permission slip for District/);
  });

  it("sends nothing unless the slip is actually verified", async () => {
    const w = fakeWorld();
    const id = await insertEvent(env, { type_id: "competition", start_at: Date.now() + 10 * DAY, end_at: Date.now() + 11 * DAY });
    await slip(id, "submitted", ["FILE1"]);
    expect(await notifySlipVerified(env, id, "U1")).toBe(false);
    expect(await notifySlipVerified(env, "missing", "U1")).toBe(false);
    expect(w.dms).toHaveLength(0);
  });
});
