/**
 * Slack side of Windup Transport: buttons in the sign-up DM open small modals (pick a vehicle per
 * leg, offer a car, or a simple choice like "driving myself"). Submissions are validated inline and
 * confirmed by DM. All ids start with "transport:" (see ./notify.ts).
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig, TransportMode } from "../../config/schema";
import { resolveRole } from "../../auth/roles";
import { staffEmailForSlack } from "../../auth/staffSlack";
import { getConfig } from "../../config/load";
import { ApiError } from "../../api/http";
import { SlackClient, type Block } from "../../slack/api";
import { esc } from "../../slack/blocks";
import type { SlackActionHandler, SlackViewHandler } from "../types";
import { MODE_LABELS, type Leg, type VehicleLeg } from "./types";
import { approvalOf, getTEvent, getVehicle, isClosed, LEGS, modesOf, slackUserRow, type TEventRow } from "./db";
import { loadEventData, vehicleOptions } from "./board";
import { addChaperone, notifyPromoted, offerCar, setSignup, type Promoted } from "./ops";
import { ensureAttending } from "./attend";
import {
  ACTION_CHAPERONE,
  ACTION_MODE_PREFIX,
  ACTION_OFFER_PARENT,
  ACTION_OFFER_STUDENT,
  dm,
  dmManagers,
  eventLine,
  legName,
  vehicleLine,
  VIEW_OFFER,
  VIEW_PICK,
  VIEW_SIMPLE,
} from "./notify";
import { formatShort } from "../../lib/time";

const pt = (text: string) => ({ type: "plain_text", text: text.slice(0, 150), emoji: true });
const SIMPLE_MODES = ["drive_self", "parent_dropoff", "other"] as const;
const PICK_MODES = ["team_bus", "carpool"] as const;

function infoModal(title: string, text: string): Record<string, unknown> {
  return { type: "modal", title: pt(title.slice(0, 24)), close: pt("OK"), blocks: [{ type: "section", text: { type: "mrkdwn", text } }] };
}

/** Event checks shared by every button. Returns a reason to show instead of the form, or null. */
function blockedReason(cfg: AppConfig, ev: TEventRow | null, mode?: TransportMode): string | null {
  if (!ev || !ev.enabled) return "Transport isn't tracked for this event any more.";
  if (ev.status === "cancelled") return "This event was cancelled.";
  if (isClosed(cfg, ev)) return "Transport sign-ups for this event are closed. Ask a mentor if you need to change your ride.";
  if (mode && !modesOf(cfg, ev).includes(mode)) return "That option isn't available for this event.";
  return null;
}

async function openView(env: Env, triggerId: string, view: Record<string, unknown>): Promise<void> {
  await SlackClient.fromEnv(env).viewsOpen(triggerId, view);
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

async function pickModal(env: Env, cfg: AppConfig, ev: TEventRow, mode: (typeof PICK_MODES)[number]): Promise<Record<string, unknown>> {
  const d = await loadEventData(env, cfg, ev);
  const kind = mode === "team_bus" ? "bus" : "car";
  const blocks: Block[] = [{ type: "section", text: { type: "mrkdwn", text: `${MODE_LABELS[mode]} for ${eventLine(cfg, ev)}. Pick a ride for each way you need one.` } }];
  let any = false;
  for (const leg of LEGS) {
    const opts = vehicleOptions(cfg, d, leg, { kind });
    if (!opts.length) {
      blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `_${legName(leg)}: no ${kind === "bus" ? "bus" : "car"} has free seats._` }] });
      continue;
    }
    any = true;
    blocks.push({
      type: "input",
      block_id: `pick_${leg}`,
      optional: true,
      label: pt(leg === "to" ? "Getting there" : "Getting home"),
      element: {
        type: "static_select",
        action_id: "v",
        placeholder: pt("Choose a ride"),
        options: opts.slice(0, 100).map((o) => {
          const at = leg === "to" ? o.departAt : o.returnAt;
          const desc = [`${o.seatsLeft} seat${o.seatsLeft === 1 ? "" : "s"} left`, at ? `leaves ${formatShort(cfg.timezone, at)}` : null].filter(Boolean).join(" · ");
          return { text: pt(o.label), description: pt(desc), value: String(o.id) };
        }),
      },
    });
  }
  if (!any) {
    const hint = mode === "carpool" ? "No carpool has free seats yet. If your family can drive, use *My family can drive*." : "The team bus is full or not set up yet.";
    return infoModal(MODE_LABELS[mode], `${hint} Ask a mentor if you need help.`);
  }
  return {
    type: "modal",
    callback_id: VIEW_PICK,
    private_metadata: JSON.stringify({ t: ev.id, m: mode }),
    title: pt(MODE_LABELS[mode]),
    submit: pt("Save"),
    close: pt("Cancel"),
    blocks,
  };
}

function simpleModal(cfg: AppConfig, ev: TEventRow, mode: (typeof SIMPLE_MODES)[number]): Record<string, unknown> {
  const legOpts = LEGS.map((l) => ({ text: pt(l === "to" ? "Getting there" : "Getting home"), value: l }));
  return {
    type: "modal",
    callback_id: VIEW_SIMPLE,
    private_metadata: JSON.stringify({ t: ev.id, m: mode }),
    title: pt(mode === "parent_dropoff" ? "Dropped off" : MODE_LABELS[mode]),
    submit: pt("Save"),
    close: pt("Cancel"),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${MODE_LABELS[mode]}* for ${eventLine(cfg, ev)}.` } },
      {
        type: "input",
        block_id: "legs",
        label: pt("Which ways?"),
        element: { type: "checkboxes", action_id: "v", options: legOpts, initial_options: legOpts },
      },
      {
        type: "input",
        block_id: "note",
        optional: mode !== "other",
        label: pt(mode === "other" ? "How are you getting there?" : "Note for mentors (optional)"),
        element: { type: "plain_text_input", action_id: "v", max_length: 300 },
      },
    ],
  };
}

async function offerModal(env: Env, cfg: AppConfig, ev: TEventRow, kind: "parent" | "student", userId: string): Promise<Record<string, unknown>> {
  const legOpts: { text: unknown; value: VehicleLeg }[] = [
    { text: pt("Both ways"), value: "both" },
    { text: pt("Getting there only"), value: "to" },
    { text: pt("Getting home only"), value: "from" },
  ];
  const blocks: Block[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          kind === "parent"
            ? `Offer your family's car for ${eventLine(cfg, ev)}. You ride in it automatically; seats are for *other* students.`
            : `Offer to drive other students to ${eventLine(cfg, ev)}. Seats are for *other* students.`,
      },
    },
  ];
  if (kind === "parent") blocks.push({ type: "input", block_id: "name", label: pt("Driver's name (parent)"), element: { type: "plain_text_input", action_id: "v", max_length: 100 } });
  const me = kind === "student" ? await slackUserRow(env, userId) : null;
  blocks.push(
    {
      type: "input",
      block_id: "phone",
      label: pt(kind === "parent" ? "Driver's phone number" : "Your phone number"),
      hint: pt(kind === "parent" ? "Shown to riders, mentors and parents." : "Shown to your riders and mentors."),
      element: { type: "plain_text_input", action_id: "v", max_length: 40 },
    },
    {
      type: "input",
      block_id: "seats",
      label: pt("Seats for other students"),
      element: { type: "number_input", action_id: "v", is_decimal_allowed: false, min_value: "1", max_value: "12", initial_value: "3" },
    },
    { type: "input", block_id: "leg", label: pt("Which ways?"), element: { type: "static_select", action_id: "v", options: legOpts, initial_option: legOpts[0] } },
    { type: "input", block_id: "depart_time", optional: true, label: pt("Leaving for the event at"), element: { type: "timepicker", action_id: "v" } },
    { type: "input", block_id: "place", optional: true, label: pt("Meeting place"), element: { type: "plain_text_input", action_id: "v", max_length: 200 } },
    { type: "input", block_id: "return_time", optional: true, label: pt("Leaving the event at"), element: { type: "timepicker", action_id: "v" } },
    { type: "input", block_id: "notes", optional: true, label: pt("Notes"), element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 500 } },
  );
  const appr = kind === "parent" ? "carpool" : "student_driver";
  const needs = approvalOf(cfg, ev)[appr];
  if (needs) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "A mentor approves the car before other students can join." }] });
  return {
    type: "modal",
    callback_id: VIEW_OFFER,
    private_metadata: JSON.stringify({ t: ev.id, k: kind, n: me ? (me.real_name || me.display_name || me.name || null) : null }),
    title: pt(kind === "parent" ? "My family can drive" : "I'm driving others"),
    submit: pt("Offer car"),
    close: pt("Cancel"),
    blocks,
  };
}

// ---------------------------------------------------------------------------
// Button handlers
// ---------------------------------------------------------------------------

const modeAction =
  (mode: TransportMode): SlackActionHandler =>
  async ({ env, payload, action }) => {
    const cfg = await getConfig(env);
    const ev = await getTEvent(env, String(action.value));
    const reason = blockedReason(cfg, ev, mode);
    if (reason) return openView(env, payload.trigger_id, infoModal("Transport", reason));
    const view = (PICK_MODES as readonly string[]).includes(mode)
      ? await pickModal(env, cfg, ev!, mode as (typeof PICK_MODES)[number])
      : simpleModal(cfg, ev!, mode as (typeof SIMPLE_MODES)[number]);
    await openView(env, payload.trigger_id, view);
  };

const offerAction =
  (kind: "parent" | "student"): SlackActionHandler =>
  async ({ env, payload, action, userId }) => {
    const cfg = await getConfig(env);
    const ev = await getTEvent(env, String(action.value));
    const reason = blockedReason(cfg, ev, kind === "parent" ? "carpool" : "student_driver");
    if (reason) return openView(env, payload.trigger_id, infoModal("Transport", reason));
    await openView(env, payload.trigger_id, await offerModal(env, cfg, ev!, kind, userId));
  };

/** Mentor clicks "Chaperone <bus>" in the chaperone alert DM. */
const chaperoneAction: SlackActionHandler = async ({ env, action, userId }) => {
  const cfg = await getConfig(env);
  const u = await slackUserRow(env, userId);
  // The clicker's staff email by the same rules that chose who got the alert (their Connect Slack
  // link first, then the roster email), never the Slack profile email on its own.
  const email = await staffEmailForSlack(env, userId);
  if (!u || !email || !(await resolveRole(env, cfg, email))) {
    await dm(env, userId, "Only mentors with dashboard access can chaperone. Ask an admin to add you.");
    return;
  }
  const v = await getVehicle(env, Number(action.value));
  const ev = v ? await getTEvent(env, v.tevent_id) : null;
  if (!v || !ev) return void (await dm(env, userId, "That bus doesn't exist any more."));
  const profile = await env.DB.prepare("SELECT name, phone FROM mentor_profiles WHERE email = ?1").bind(email).first<{ name: string | null; phone: string | null }>();
  try {
    await addChaperone(env, cfg, v, { email, name: profile?.name ?? (u.real_name || u.display_name || u.name), phone: profile?.phone ?? null }, { id: email, staff: true });
    await dm(
      env,
      userId,
      `✅ You're chaperoning *${esc(v.label)}* for ${eventLine(cfg, ev)}.${profile?.phone ? "" : " Add your phone number on the dashboard's Transport page so riders and parents can reach you."}`,
    );
  } catch (e) {
    await dm(env, userId, e instanceof ApiError ? e.message : "Something went wrong. Try the dashboard instead.");
  }
};

// ---------------------------------------------------------------------------
// Submissions
// ---------------------------------------------------------------------------

function meta(payload: any): { t: string; m?: TransportMode; k?: "parent" | "student"; n?: string | null } {
  try {
    return JSON.parse(payload?.view?.private_metadata ?? "{}");
  } catch {
    return { t: "" };
  }
}

const values = (payload: any) => payload?.view?.state?.values ?? {};
const errors = (block: string, message: string) => ({ response_action: "errors", errors: { [block]: message } });

function background(ctx: ExecutionContext | undefined, p: Promise<unknown>): Promise<void> | void {
  const q = p.catch((e) => console.error("transport Slack background work failed", e));
  try {
    if (ctx) return void ctx.waitUntil(q);
  } catch {
    /* fall through */
  }
  return q.then(() => {});
}

async function loadForSubmit(env: Env, payload: any, firstBlock: string) {
  const m = meta(payload);
  const userId: string = payload?.user?.id ?? "";
  const cfg = await getConfig(env);
  const ev = m.t ? await getTEvent(env, m.t) : null;
  const reason = blockedReason(cfg, ev, m.m);
  return { m, userId, cfg, ev, err: !userId ? errors(firstBlock, "Something went wrong. Close this and try again.") : reason ? errors(firstBlock, reason) : null };
}

const pickSubmit: SlackViewHandler = async ({ env, ctx, payload }) => {
  const v = values(payload);
  const chosen = LEGS.map((leg) => ({ leg, id: v[`pick_${leg}`]?.v?.selected_option?.value as string | undefined })).filter((x) => x.id);
  const firstBlock = v.pick_to ? "pick_to" : "pick_from";
  const { m, userId, cfg, ev, err } = await loadForSubmit(env, payload, firstBlock);
  if (err) return err;
  if (!chosen.length) return errors(firstBlock, "Pick a ride for at least one way.");
  const lines: string[] = [];
  const promoted: Promoted[] = [];
  const saved: Leg[] = [];
  for (const { leg, id } of chosen) {
    try {
      const r = await setSignup(env, cfg, ev!, userId, leg, { mode: m.m!, vehicleId: Number(id) }, { id: userId, staff: false });
      promoted.push(...r.promoted);
      saved.push(leg);
      lines.push(`• ${legName(leg)}: ${r.vehicle ? vehicleLine(cfg, r.vehicle, leg) : MODE_LABELS[m.m!]}`);
    } catch (e) {
      return partialFailure(ctx, env, cfg, ev!, userId, promoted, saved, lines, `pick_${leg}`, leg, e);
    }
  }
  await background(ctx, afterRide(env, cfg, ev!, userId, promoted, `✅ You're signed up for ${eventLine(cfg, ev!)}:\n${lines.join("\n")}`));
  return null;
};

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/**
 * One leg of a two-leg submission failed. Nothing saved: just show the error. Otherwise the saved leg
 * stays saved and gets its usual follow-up (attending mark, promoted waiters, confirmation DM), and the
 * modal stays open on the failed leg, saying which one is already saved.
 */
async function partialFailure(
  ctx: ExecutionContext | undefined,
  env: Env,
  cfg: AppConfig,
  ev: TEventRow,
  userId: string,
  promoted: Promoted[],
  saved: Leg[],
  lines: string[],
  block: string,
  failed: Leg,
  e: unknown,
) {
  const reason = e instanceof ApiError ? e.message : "Couldn't save that. Try again.";
  if (!saved.length) return errors(block, reason);
  await background(
    ctx,
    afterRide(env, cfg, ev, userId, promoted, `✅ Saved for ${eventLine(cfg, ev)}:\n${lines.join("\n")}\n⚠️ ${cap(legName(failed))} wasn't saved: ${reason}`),
  );
  return errors(block, `${cap(saved.map(legName).join(" and "))} is saved. ${cap(legName(failed))} wasn't: ${reason}`);
}

const simpleSubmit: SlackViewHandler = async ({ env, ctx, payload }) => {
  const v = values(payload);
  const legs = ((v.legs?.v?.selected_options ?? []) as { value: string }[]).map((o) => o.value).filter((x): x is Leg => x === "to" || x === "from");
  const note = (v.note?.v?.value as string | undefined) ?? null;
  const { m, userId, cfg, ev, err } = await loadForSubmit(env, payload, "legs");
  if (err) return err;
  if (!legs.length) return errors("legs", "Pick at least one way.");
  const promoted: Promoted[] = [];
  const saved: Leg[] = [];
  for (const leg of legs) {
    try {
      promoted.push(...(await setSignup(env, cfg, ev!, userId, leg, { mode: m.m!, note }, { id: userId, staff: false })).promoted);
      saved.push(leg);
    } catch (e) {
      const lines = saved.map((l) => `• ${legName(l)}: ${MODE_LABELS[m.m!]}`);
      return partialFailure(ctx, env, cfg, ev!, userId, promoted, saved, lines, "legs", leg, e);
    }
  }
  const approval = m.m === "drive_self" && approvalOf(cfg, ev!).drive_self ? " A mentor needs to approve this; you'll get a DM when they do." : "";
  await background(
    ctx,
    afterRide(env, cfg, ev!, userId, promoted, `✅ Saved *${MODE_LABELS[m.m!]}* (${legs.map(legName).join(" and ")}) for ${eventLine(cfg, ev!)}.${approval}`),
  );
  return null;
};

/**
 * After a student picked a ride in Slack: mark them attending when unanswered (a ride implies
 * attending), tell promoted waiters, then confirm by DM. Runs after the modal is acknowledged.
 */
async function afterRide(env: Env, cfg: AppConfig, ev: TEventRow, userId: string, promoted: Promoted[], confirm: string): Promise<void> {
  const attend = await ensureAttending(env, cfg, ev, userId, "reminder_dm");
  if (attend) await attend();
  await notifyPromoted(env, cfg, ev, promoted);
  await dm(env, userId, confirm);
}

/** "HH:mm" on the local date of `dayMs` -> ms. */
function localTime(cfg: AppConfig, dayMs: number, hhmm: string | undefined): number | null {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, mi] = hhmm.split(":").map(Number);
  return DateTime.fromMillis(dayMs, { zone: cfg.timezone }).set({ hour: h, minute: mi, second: 0, millisecond: 0 }).toMillis();
}

const offerSubmit: SlackViewHandler = async ({ env, ctx, payload }) => {
  const v = values(payload);
  const m = meta(payload);
  const kind = m.k === "student" ? "student" : "parent";
  const firstBlock = kind === "parent" ? "name" : "phone";
  const { userId, cfg, ev, err } = await loadForSubmit(env, { ...payload, view: { ...payload?.view, private_metadata: JSON.stringify({ t: m.t, m: kind === "parent" ? "carpool" : "student_driver" }) } }, firstBlock);
  if (err) return err;
  const phone = String(v.phone?.v?.value ?? "").trim();
  if (phone.replace(/\D/g, "").length < 7) return errors("phone", "Enter a phone number.");
  const seats = Number(v.seats?.v?.value);
  if (!Number.isInteger(seats) || seats < 1 || seats > 12) return errors("seats", "Enter 1 to 12 seats.");
  const leg = (v.leg?.v?.selected_option?.value ?? "both") as VehicleLeg;
  const endDay = ev!.all_day ? ev!.end_at - 1 : ev!.end_at;
  try {
    const r = await offerCar(
      env,
      cfg,
      ev!,
      userId,
      {
        leg,
        driverKind: kind,
        driverName: kind === "parent" ? (v.name?.v?.value ?? null) : (m.n ?? null),
        driverPhone: phone,
        capacity: seats,
        departAt: leg === "from" ? null : localTime(cfg, ev!.start_at, v.depart_time?.v?.selected_time),
        returnAt: leg === "to" ? null : localTime(cfg, endDay, v.return_time?.v?.selected_time),
        departLocation: v.place?.v?.value ?? null,
        notes: v.notes?.v?.value ?? null,
      },
      { id: userId, staff: false },
    );
    const car = (await getVehicle(env, r.vehicleId))!;
    const attend = await ensureAttending(env, cfg, ev!, userId, "reminder_dm");
    await background(
      ctx,
      (async () => {
        if (attend) await attend();
        await notifyPromoted(env, cfg, ev!, r.promoted);
        await dm(
          env,
          userId,
          `✅ Thanks! *${esc(car.label)}* (${seats} seat${seats === 1 ? "" : "s"}) is offered for ${eventLine(cfg, ev!)}.${
            r.pending ? " A mentor will approve it before others can join; you'll get a DM." : " Other students can join it now."
          }`,
        );
        if (r.pending) await dmManagers(env, cfg, `🚗 *${esc(car.label)}* (${seats} seats) was offered for ${eventLine(cfg, ev!)} and needs approval on the Transport board.`);
      })(),
    );
    return null;
  } catch (e) {
    return errors(firstBlock, e instanceof ApiError ? e.message : "Couldn't save that. Try again.");
  }
};

export const slackActions: Record<string, SlackActionHandler> = {
  ...Object.fromEntries(([...PICK_MODES, ...SIMPLE_MODES] as TransportMode[]).map((mode) => [`${ACTION_MODE_PREFIX}${mode}`, modeAction(mode)])),
  [ACTION_OFFER_PARENT]: offerAction("parent"),
  [ACTION_OFFER_STUDENT]: offerAction("student"),
  [ACTION_CHAPERONE]: chaperoneAction,
};

export const slackViews: Record<string, SlackViewHandler> = {
  [VIEW_PICK]: pickSubmit,
  [VIEW_SIMPLE]: simpleSubmit,
  [VIEW_OFFER]: offerSubmit,
};
