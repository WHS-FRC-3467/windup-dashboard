/**
 * Permission slips: DM prompt with an upload button, Slack upload modal (file_input),
 * saving photos to the event's Shared Drive folder, and deadline reminders.
 */
import type { Env } from "../env";
import type { EventRow, SlackUserRow, SlipRow } from "../db/types";
import { getConfig } from "../config/load";
import { eventTypeById, parseDuration, type AppConfig, type EventType } from "../config/schema";
import { FileTooLargeError, SlackClient, type Block, type SlackFile } from "../slack/api";
import { ensureEventFolder, uploadToDrive } from "../google/drive";
import { formatShort, isoDate } from "../lib/time";
import { logSlip } from "./log";
import { getExpectedResponders, slipRequiredFor } from "../slack/roster";
import { queueDms, type QueuedDm } from "../slack/outbox";
import { slipFormFor, slipFormUrl } from "./form";

import { SLIP_MODAL_CALLBACK, SLIP_UPLOAD_ACTION } from "./ids";
export { SLIP_MODAL_CALLBACK, SLIP_UPLOAD_ACTION };

const MAX_FILES = 10;

async function loadEvent(env: Env, eventId: string): Promise<EventRow | null> {
  return env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(eventId).first<EventRow>();
}

async function loadSlip(env: Env, eventId: string, userId: string): Promise<SlipRow | null> {
  return env.DB.prepare("SELECT * FROM slips WHERE event_id = ?1 AND user_id = ?2").bind(eventId, userId).first<SlipRow>();
}

function slipSettings(cfg: AppConfig, ev: Pick<EventRow, "type_id">): NonNullable<EventType["permission_slip"]> | null {
  const s = eventTypeById(cfg, ev.type_id)?.permission_slip;
  return s?.required ? s : null;
}

/** Slip deadline (ms) for an event, or null if its type doesn't require slips. */
export function slipDeadline(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">): number | null {
  const s = slipSettings(cfg, ev);
  return s ? ev.start_at - parseDuration(s.deadline_before) : null;
}

/** Slack mrkdwn escaping for user-provided text. */
function mrkdwnEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The DM text + blocks asking for a slip, with a link to the student's pre-filled form when `slips.form` is set. */
export async function slipPromptMessage(
  env: Env,
  cfg: AppConfig,
  ev: EventRow,
  userId: string,
  slip: SlipRow | null,
  prefix = "",
): Promise<{ text: string; blocks: Block[] }> {
  const deadline = slipDeadline(cfg, ev) ?? ev.start_at;
  const title = mrkdwnEscape(ev.title);
  let text = `${prefix}📝 *${title}* needs a signed permission slip by *${formatShort(cfg.timezone, deadline)}*. Take clear photos of every signed page and upload them here.`;
  const form = slipFormFor(cfg, ev);
  if (form) {
    const url = await slipFormUrl(env, ev.id, userId);
    text += `\n\n📄 <${url}|Download the ${mrkdwnEscape(form.title)}>: it's already filled in for this event. Print it or fill it in on a phone, have a parent or guardian sign both pages, then upload it.`;
  }
  if (slip?.status === "rejected") {
    text += `\n\n⚠️ Your last slip wasn't accepted${slip.note ? `: _${mrkdwnEscape(slip.note)}_` : "."} Please upload it again.`;
  }
  const blocks: Block[] = [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: SLIP_UPLOAD_ACTION,
          value: ev.id,
          style: "primary",
          text: { type: "plain_text", text: "Upload permission slip", emoji: true },
        },
      ],
    },
  ];
  // Plain-text fallback (notifications): Slack's <url|label> becomes "label: url".
  return { text: text.replace(/\*/g, "").replace(/<([^|>]+)\|([^>]+)>/g, "$2 ($1)"), blocks };
}

/** DM the student an "Upload permission slip" button if the event's type requires a slip and none is submitted/verified. */
export async function promptForSlip(env: Env, eventId: string, userId: string): Promise<void> {
  const ev = await loadEvent(env, eventId);
  if (!ev || ev.status === "cancelled") return;
  const cfg = await getConfig(env);
  if (!slipSettings(cfg, ev)) return;
  // Only students (the type's roster groups) need slips; other attendees are just tracked.
  if (!slipRequiredFor(await getExpectedResponders(env, cfg, ev.type_id), userId)) return;
  const slip = await loadSlip(env, eventId, userId);
  if (slip && (slip.status === "submitted" || slip.status === "verified")) return;
  const msg = await slipPromptMessage(env, cfg, ev, userId, slip);
  await SlackClient.fromEnv(env).postDm(userId, msg.text, msg.blocks, { kind: "slip_prompt", eventId });
}

/**
 * Tell the student their slip was verified by a mentor. Wording differs for an uploaded photo
 * vs. a paper slip an admin marked as received. Returns false if nothing was sent.
 */
export async function notifySlipVerified(env: Env, eventId: string, userId: string): Promise<boolean> {
  const ev = await loadEvent(env, eventId);
  if (!ev || ev.status === "cancelled") return false;
  const slip = await loadSlip(env, eventId, userId);
  if (!slip || slip.status !== "verified") return false;
  const cfg = await getConfig(env);
  let uploaded = false;
  try {
    uploaded = !!slip.drive_file_ids && (JSON.parse(slip.drive_file_ids) as string[]).length > 0;
  } catch {
    uploaded = false;
  }
  const title = ev.title.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]!);
  const when = formatShort(cfg.timezone, ev.start_at);
  const text = uploaded
    ? `✅ Your permission slip for *${title}* (${when}) has been verified by a mentor. You're all set!`
    : `✅ A mentor received your paper permission slip for *${title}* (${when}). You're all set!`;
  await SlackClient.fromEnv(env).postDm(userId, text.replace(/\*/g, ""), [{ type: "section", text: { type: "mrkdwn", text } }], { kind: "slip_verified", eventId });
  return true;
}

/** Open the upload modal (file_input block) in response to the button. Must be called within 3s of the click. */
export async function openSlipModal(env: Env, triggerId: string, eventId: string, userId: string): Promise<void> {
  const ev = await loadEvent(env, eventId);
  const title = ev?.title ?? "this event";
  await SlackClient.fromEnv(env).viewsOpen(triggerId, {
    type: "modal",
    callback_id: SLIP_MODAL_CALLBACK,
    private_metadata: JSON.stringify({ eventId }),
    title: { type: "plain_text", text: "Permission slip" },
    submit: { type: "plain_text", text: "Upload" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Upload your signed permission slip for *${mrkdwnEscape(title)}*. Add a clear photo of every signed page (or a PDF).`,
        },
      },
      {
        type: "input",
        block_id: "slip_files",
        label: { type: "plain_text", text: "Photos of the signed slip" },
        element: {
          type: "file_input",
          action_id: "files",
          filetypes: ["jpg", "jpeg", "png", "heic", "pdf"],
          max_files: MAX_FILES,
        },
      },
    ],
  });
  void userId;
}

type SubmittedFile = Partial<SlackFile> & { id: string };
/** Largest slip file taken (a phone photo is a few MB, a scanned PDF rarely over 10). */
export const MAX_SLIP_BYTES = 20 * 1024 * 1024;

function extensionFor(f: SubmittedFile, contentType: string): string {
  const fromName = /\.([A-Za-z0-9]{1,8})$/.exec(f.name ?? "")?.[1];
  if (fromName) return fromName.toLowerCase();
  if (f.filetype) return f.filetype.toLowerCase();
  const mime = (f.mimetype || contentType).toLowerCase();
  if (mime.includes("jpeg")) return "jpg";
  if (mime.includes("png")) return "png";
  if (mime.includes("heic")) return "heic";
  if (mime.includes("pdf")) return "pdf";
  return "bin";
}

function cleanFileName(s: string): string {
  return s.replace(/[\/\\"]/g, " ").replace(/\s+/g, " ").trim();
}

async function studentName(env: Env, slack: SlackClient, userId: string, fallback: string | undefined): Promise<string> {
  const row = await env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(userId).first<SlackUserRow>();
  if (row) return row.real_name || row.display_name || row.name || userId;
  try {
    const { user } = await slack.usersInfo(userId);
    return user.profile?.real_name || user.real_name || user.profile?.display_name || user.name || fallback || userId;
  } catch {
    return fallback || userId;
  }
}

/**
 * Handle the modal submission. Return a Slack response body (e.g. {response_action:"errors",...})
 * or null to close the modal. Slow work (download from Slack, upload to Drive) goes in ctx.waitUntil.
 */
export async function handleSlipSubmission(env: Env, ctx: ExecutionContext, payload: any): Promise<Record<string, unknown> | null> {
  const files: SubmittedFile[] = (payload?.view?.state?.values?.slip_files?.files?.files ?? []).filter((f: any) => f && f.id);
  if (files.length === 0) {
    return { response_action: "errors", errors: { slip_files: "Please add at least one photo" } };
  }
  let eventId = "";
  try {
    eventId = String(JSON.parse(payload.view.private_metadata ?? "{}").eventId ?? "");
  } catch {
    /* handled below */
  }
  const userId: string = payload?.user?.id ?? "";
  if (!eventId || !userId) {
    return { response_action: "errors", errors: { slip_files: "Something went wrong. Close this and press the button again." } };
  }
  ctx.waitUntil(processSlipUpload(env, eventId, userId, files.slice(0, MAX_FILES), payload?.user?.name));
  return null;
}

/** Background part of a submission: Slack -> Drive, then update the slip row and DM the student. */
export async function processSlipUpload(env: Env, eventId: string, userId: string, files: SubmittedFile[], fallbackName?: string): Promise<void> {
  const slack = SlackClient.fromEnv(env);
  let title = "your event";
  try {
    const ev = await loadEvent(env, eventId);
    if (!ev) throw new Error(`Event ${eventId} not found`);
    title = ev.title;
    const cfg = await getConfig(env);
    const folderId = await ensureEventFolder(env, cfg, ev);
    const name = cleanFileName(await studentName(env, slack, userId, fallbackName));
    const now = Date.now();
    const date = isoDate(cfg.timezone, now);
    const ids: string[] = [];
    for (let i = 0; i < files.length; i++) {
      let f = files[i];
      if (!f.url_private_download && !f.url_private) f = { ...f, ...(await slack.filesInfo(f.id)).file };
      const url = f.url_private_download || f.url_private!;
      // A Worker has 128 MB and the file is held in memory twice on its way to Drive, so a
      // huge scan would kill this task before it could tell the student anything.
      if (typeof f.size === "number" && f.size > MAX_SLIP_BYTES) throw new FileTooLargeError(f.size, MAX_SLIP_BYTES);
      const dl = await slack.downloadPrivate(url, MAX_SLIP_BYTES);
      if (dl.contentType.startsWith("text/html")) {
        throw new Error("Slack returned an HTML page instead of the file (is the files:read scope granted?)");
      }
      const mime = f.mimetype || dl.contentType;
      const fileName = `${name} - ${date} (${i + 1}/${files.length}).${extensionFor(f, dl.contentType)}`;
      ids.push(await uploadToDrive(env, folderId, fileName, mime, dl.bytes));
    }

    const existing = await loadSlip(env, eventId, userId);
    let prior: string[] = [];
    try {
      prior = existing?.drive_file_ids ? (JSON.parse(existing.drive_file_ids) as string[]) : [];
    } catch {
      prior = [];
    }
    await env.DB.prepare(
      `INSERT INTO slips (event_id, user_id, status, drive_file_ids, submitted_at, note, updated_at)
       VALUES (?1, ?2, 'submitted', ?3, ?4, NULL, ?4)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = 'submitted', drive_file_ids = ?3, submitted_at = ?4,
         note = NULL, verified_by = NULL, verified_at = NULL, updated_at = ?4`,
    )
      .bind(eventId, userId, JSON.stringify([...prior, ...ids]), now)
      .run();

    const n = ids.length;
    await logSlip(env, { eventId, userId, action: "submitted", files: n, at: now });
    await slack.postDm(userId, `✅ Got your permission slip for ${title} (${n} ${n === 1 ? "photo" : "photos"}). A mentor will verify it.`, undefined, {
      kind: "slip_received",
      eventId,
    });
  } catch (e) {
    console.error("Permission slip upload failed", { eventId, userId }, e);
    try {
      await slack.postDm(
        userId,
        e instanceof FileTooLargeError
          ? `⚠️ That file is too big for your ${title} permission slip (the limit is ${MAX_SLIP_BYTES / 1024 / 1024} MB each). Take a photo or a smaller scan and try again with the button above, or hand in a paper copy to a mentor.`
          : `⚠️ Upload failed for your ${title} permission slip. Please try again with the button above, or hand in a paper copy to a mentor.`,
        undefined,
        { kind: "slip_upload_failed", eventId },
      );
    } catch (e2) {
      console.error("Could not DM slip failure", e2);
    }
  }
}

/**
 * Queue a DM to attendees still missing a slip at each configured slip reminder (once each,
 * reminders_sent kind='slip'). The DMs go out through the outbox over the next minute or two.
 */
export async function runSlipReminders(env: Env, now: Date): Promise<void> {
  const t = now.getTime();
  const cfg = await getConfig(env);
  const events = (
    await env.DB.prepare("SELECT * FROM events WHERE published_at IS NOT NULL AND status = 'scheduled' AND start_at > ?1 ORDER BY start_at")
      .bind(t)
      .all<EventRow>()
  ).results;

  for (const ev of events) {
    const s = slipSettings(cfg, ev);
    if (!s) continue;
    const deadline = ev.start_at - parseDuration(s.deadline_before);
    for (const r of s.reminders) {
      const at = deadline - parseDuration(r.before);
      if (t < at || t >= ev.start_at) continue;
      if (ev.published_at != null && at < ev.published_at) continue;
      // Claim the reminder first so overlapping cron runs never double-send.
      const claim = await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (event_id, kind, reminder_key, sent_at) VALUES (?1, 'slip', ?2, ?3)")
        .bind(ev.id, r.before, t)
        .run();
      if (claim.meta.changes === 0) continue;

      const users = (
        await env.DB.prepare(
          `SELECT r.user_id, s.status AS slip_status, s.note AS slip_note FROM responses r
           LEFT JOIN slips s ON s.event_id = r.event_id AND s.user_id = r.user_id
           WHERE r.event_id = ?1 AND r.status = 'attending' AND (s.status IS NULL OR s.status NOT IN ('submitted', 'verified'))`,
        )
          .bind(ev.id)
          .all<{ user_id: string; slip_status: SlipRow["status"] | null; slip_note: string | null }>()
      ).results;
      const expected = new Set(await getExpectedResponders(env, cfg, ev.type_id));
      const dms: QueuedDm[] = [];
      for (const u of users) {
        if (!slipRequiredFor(expected, u.user_id)) continue;
        const slip = u.slip_status ? ({ status: u.slip_status, note: u.slip_note } as SlipRow) : null;
        const msg = await slipPromptMessage(env, cfg, ev, u.user_id, slip, "Reminder: ");
        dms.push({ userId: u.user_id, text: msg.text, blocks: msg.blocks, meta: { kind: "slip_reminder", eventId: ev.id } });
      }
      if (dms.length) await queueDms(env, dms, t);
    }
  }
}
