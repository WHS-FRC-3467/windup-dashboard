/**
 * Slack DMs from Windup Purchases: a requester hears when their parts are approved, denied,
 * shipped or received (#42).
 *
 * `dmQueue` is the app's only send path, and it does nothing while purchases.send_messages is off
 * (the default), except for the admin's "Send Slack reminder" button. DMs go through the DM outbox (src/slack/outbox.ts), so a request that decides a
 * whole cart costs one D1 batch here, not Slack calls. Everything is best-effort: a failure is
 * logged and never reaches the admin's request.
 *
 * Called from the dashboard API only (src/apps/purchases/api.ts). The Claude connector tools never
 * call it: connector tools send no Slack messages. DMs to the people who approve and order parts are
 * in ./reminders.ts (cron only) and use `dmQueue` too.
 */
import type { Env } from "../../env";
import { getConfig } from "../../config/load";
import type { Block } from "../../slack/api";
import { esc } from "../../slack/blocks";
import { queueDms } from "../../slack/outbox";
import { ownsRow, type Actor } from "./db";
import { staffSlackIds } from "../../auth/staffSlack";

/** Whether Purchases may message people (purchases.send_messages). */
export async function messagingOn(env: Env): Promise<boolean> {
  return (await getConfig(env)).purchases.send_messages;
}

export interface PurchaseDm {
  userId: string;
  text: string;
}

/**
 * Queue DMs in the DM outbox. Does nothing while purchases.send_messages is off. Returns how many were queued.
 * `adminReminder` is only for the "Send Slack reminder" button (sendReminderNow): an admin pressed it, and it
 * reaches only purchases.reminders.people, so it works while the switch is off. Nothing else may pass it.
 */
export async function dmQueue(env: Env, dms: PurchaseDm[], opts: { adminReminder?: boolean } = {}): Promise<number> {
  if (!dms.length) return 0;
  if (!opts.adminReminder && !(await messagingOn(env))) {
    console.log(`purchases: send_messages is off; not DMing ${dms.length} people`);
    return 0;
  }
  try {
    return await queueDms(
      env,
      dms.map((d) => ({
        userId: d.userId,
        text: d.text.replace(/\*/g, ""),
        blocks: [{ type: "section", text: { type: "mrkdwn", text: d.text } }] as Block[],
        meta: { kind: "purchases" as const },
      })),
    );
  } catch (e) {
    console.error(`purchases: could not queue ${dms.length} DMs`, e);
    return 0;
  }
}

export type RequesterNews = "approved" | "denied" | "shipped" | "received";

const HEADLINE: Record<RequesterNews, string> = {
  approved: "✅ *Approved:* these parts you asked for are in the cart to be ordered.",
  denied: "❌ *Not approved:* these parts you asked for won't be ordered.",
  shipped: "📦 *Shipped:* an order with these parts you asked for is on its way.",
  received: "🎉 *Arrived:* these parts you asked for are here.",
};

/** Items listed in one DM; the rest are counted. */
const MAX_LINES = 10;

/** What a requester DM says about one item. */
export interface NewsItem {
  name: string;
  qty: number;
  requested_qty: number | null;
  decision_note: string | null;
}

/** The text of one requester DM (mrkdwn). Also used by Settings → "Send test DMs" (src/slack/testDm.ts). */
export function requesterText(news: RequesterNews, items: NewsItem[], link: string): string {
  const lines = items.slice(0, MAX_LINES).map((i) => {
    const asked = news === "approved" && i.requested_qty != null && i.requested_qty !== i.qty ? ` (you asked for ${i.requested_qty})` : "";
    const note = news === "denied" && i.decision_note ? `: ${esc(i.decision_note)}` : "";
    return `• ${i.qty} × ${esc(i.name)}${asked}${note}`;
  });
  if (items.length > MAX_LINES) lines.push(`…and ${items.length - MAX_LINES} more`);
  return `${HEADLINE[news]}\n${lines.join("\n")}\n<${link}|See your requests>`;
}

interface NewsRow extends NewsItem {
  id: string;
  request_id: string;
  requester_kind: "slack" | "google";
  requester_id: string;
}

/**
 * Tell the requesters of these items what happened to them: one DM per person, listing their items.
 * Skips the person who did it (an admin deciding their own request), past orders, withdrawn
 * requests and requesters with no Slack account. A request made with Google sign-in reaches that
 * person's linked Slack account, or the one roster account with that email. Never throws; returns how many DMs were queued.
 *
 * Cost while messages are on: one read of the items, one or two lookups when a requester signed in
 * with Google, one batch to queue. While off: nothing after the config check.
 */
export async function notifyRequesters(env: Env, actor: Actor, itemIds: string[], news: RequesterNews): Promise<number> {
  try {
    if (!itemIds.length || !(await messagingOn(env))) return 0;
    const { results } = await env.DB.prepare(
      `SELECT i.id, i.name, i.qty, i.requested_qty, i.decision_note, i.request_id, r.requester_kind, r.requester_id
       FROM purchase_items i JOIN purchase_requests r ON r.id = i.request_id
       WHERE i.id IN (SELECT value FROM json_each(?1)) AND r.source != 'past_order' AND r.withdrawn_at IS NULL
       ORDER BY i.rowid`,
    )
      .bind(JSON.stringify(itemIds))
      .all<NewsRow>();
    const rows = results.filter((r) => !ownsRow(actor, r.requester_kind, r.requester_id));
    if (!rows.length) return 0;

    // Requests made with Google sign-in: the requester's linked Slack account, or the one roster
    // account with that email (src/auth/staffSlack.ts).
    const emails = rows.filter((r) => r.requester_kind === "google").map((r) => r.requester_id);
    const slackOf = emails.length ? await staffSlackIds(env, emails) : new Map<string, string>();

    const perUser = new Map<string, NewsRow[]>();
    for (const r of rows) {
      const userId = r.requester_kind === "slack" ? r.requester_id : slackOf.get(r.requester_id.toLowerCase());
      if (!userId || userId === actor.slackId) continue;
      perUser.set(userId, [...(perUser.get(userId) ?? []), r]);
    }

    const base = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
    const dms: PurchaseDm[] = [];
    for (const [userId, items] of perUser) {
      const requests = [...new Set(items.map((i) => i.request_id))];
      const link = requests.length === 1 ? `${base}/purchases/my?request=${requests[0]}` : `${base}/purchases/my`;
      dms.push({ userId, text: requesterText(news, items, link) });
    }
    return await dmQueue(env, dms);
  } catch (e) {
    console.error(`purchases: could not notify requesters (${news})`, e);
    return 0;
  }
}
