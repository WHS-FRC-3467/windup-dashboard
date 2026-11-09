import type { Env } from "../env";
import { parseDuration, audienceFor } from "../config/schema";
import { eventTypeById } from "../config/schema";
import { getConfig } from "../config/load";
import type { EventRow } from "../db/types";
import { isLocked, listResponses } from "../db/rsvp";
import { SlackClient } from "./api";
import { buildDmBlocks, reminderIntro } from "./blocks";
import { slipDeadlineFor } from "./publish";
import { getExpectedResponders } from "./roster";
import { upsertSlackUsers } from "./users";

/** DM non-responders for each configured RSVP reminder that is due (once each, via reminders_sent kind='rsvp'). */
export async function runRsvpReminders(env: Env, now: Date): Promise<void> {
  const cfg = await getConfig(env);
  const nowMs = now.getTime();
  const events = (
    await env.DB.prepare(
      `SELECT * FROM events WHERE published_at IS NOT NULL AND message_ts IS NOT NULL
         AND status = 'scheduled' AND start_at > ?1 ORDER BY start_at`,
    )
      .bind(nowMs)
      .all<EventRow>()
  ).results;
  if (events.length === 0) return;

  let client: SlackClient | null = null;
  for (const ev of events) {
    const type = eventTypeById(cfg, ev.type_id);
    if (!type || type.reminders.length === 0 || isLocked(cfg, ev, nowMs)) continue;

    // Reminders that are due and were scheduled after the post went out.
    const due = type.reminders.filter((r) => {
      const at = ev.start_at - parseDuration(r.before);
      return nowMs >= at && at > (ev.published_at ?? Infinity);
    });
    if (due.length === 0) continue;

    // Claim each due reminder (INSERT OR IGNORE); only DM if at least one was newly claimed.
    // If several were due at once (e.g. after downtime) people still get just one DM.
    let claimed = false;
    for (const r of due) {
      const res = await env.DB.prepare("INSERT OR IGNORE INTO reminders_sent (event_id, kind, reminder_key, sent_at) VALUES (?1, 'rsvp', ?2, ?3)")
        .bind(ev.id, r.before, nowMs)
        .run();
      if (res.meta.changes > 0) claimed = true;
    }
    if (!claimed) continue;

    const responded = new Set((await listResponses(env, ev.id)).map((r) => r.user_id));
    const targets = (await getExpectedResponders(env, cfg, ev.type_id)).filter((u) => !responded.has(u));
    if (targets.length === 0) continue;

    client ??= SlackClient.fromEnv(env);
    const msg = buildDmBlocks({
      event: ev,
      timezone: cfg.timezone,
      intro: reminderIntro(ev.title),
      buttons: true,
      slipDeadline: slipDeadlineFor(cfg, ev),
    });
    for (const userId of targets) {
      try {
        await client.postDm(userId, msg.text, msg.blocks, { kind: "rsvp_reminder", eventId: ev.id });
      } catch (e) {
        console.error(`RSVP reminder DM to ${userId} for ${ev.id} failed`, e);
      }
    }
  }
}

/** Refresh slack_users, usergroups and usergroup_members from Slack. Called hourly by the scheduler. */
export async function refreshRoster(env: Env, now: Date): Promise<void> {
  const cfg = await getConfig(env);
  const nowMs = now.getTime();
  const client = SlackClient.fromEnv(env);

  await upsertSlackUsers(env, await client.usersList(), nowMs);

  const { usergroups } = await client.usergroupsList();
  if (usergroups.length) {
    await env.DB.batch(
      usergroups.map((g) =>
        env.DB.prepare(
          `INSERT INTO usergroups (id, handle, name, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(id) DO UPDATE SET handle = ?2, name = ?3, updated_at = ?4`,
        ).bind(g.id, g.handle ?? null, g.name ?? null, nowMs),
      ),
    );
  }

  const groupIds = new Set<string>(cfg.roster.default_usergroups);
  for (const t of cfg.event_types) for (const g of audienceFor(cfg, t)) groupIds.add(g);

  const stmts: D1PreparedStatement[] = [];
  for (const gid of groupIds) {
    let users: string[];
    try {
      users = (await client.usergroupUsers(gid)).users ?? [];
    } catch (e) {
      // Keep the previous members rather than wiping the roster on a transient/config error.
      console.error(`refreshRoster: usergroups.users.list(${gid}) failed`, e);
      continue;
    }
    stmts.push(env.DB.prepare("DELETE FROM usergroup_members WHERE usergroup_id = ?1").bind(gid));
    for (const u of new Set(users)) {
      stmts.push(env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES (?1, ?2)").bind(gid, u));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * DM expected responders who haven't answered that responses are open again (admin reopen).
 * Returns the number of DMs sent.
 */
export async function notifyResponsesReopened(env: Env, eventId: string): Promise<number> {
  const cfg = await getConfig(env);
  const ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(eventId).first<EventRow>();
  if (!ev || ev.status !== "scheduled") return 0;
  const responded = new Set((await listResponses(env, ev.id)).map((r) => r.user_id));
  const targets = (await getExpectedResponders(env, cfg, ev.type_id)).filter((u) => !responded.has(u));
  if (targets.length === 0) return 0;
  const client = SlackClient.fromEnv(env);
  const msg = buildDmBlocks({
    event: ev,
    timezone: cfg.timezone,
    intro: `🔓 Responses for *${ev.title.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch]!)}* are open again. Can you make it?`,
    buttons: true,
    slipDeadline: slipDeadlineFor(cfg, ev),
  });
  let sent = 0;
  for (const userId of targets) {
    try {
      await client.postDm(userId, msg.text, msg.blocks, { kind: "responses_reopened", eventId: ev.id });
      sent++;
    } catch (e) {
      console.error(`Reopen DM to ${userId} for ${ev.id} failed`, e);
    }
  }
  return sent;
}
