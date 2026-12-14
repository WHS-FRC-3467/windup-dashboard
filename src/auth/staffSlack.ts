/**
 * Staff (Google sign-in) ↔ Slack account links, so the dashboard can DM mentors and admins.
 *
 * A staff member's Slack account is, in order:
 *  1. their link in `staff_slack_links`: made by the mentor ("Connect Slack" in the account menu, a
 *     Sign in with Slack while signed in with Google, so Slack itself proves the account is theirs)
 *     or by an admin (Settings → Dashboard access → Staff Slack accounts);
 *  2. otherwise the one roster account (slack_users, synced from Slack profiles) whose email is their
 *     sign-in email, unless that account is linked to someone else. None or more than one → no match,
 *     so an ambiguous roster never sends a mentor's DMs to someone else.
 * A linked or matched account that Slack has since deactivated counts as none.
 *
 * Every place that turns a staff email into a Slack id goes through here (one query for any number
 * of emails), so a link set in one place works everywhere.
 */
import type { Env } from "../env";

export type StaffSlackSource = "slack_signin" | "admin" | "email";

export interface StaffSlack {
  userId: string;
  source: StaffSlackSource;
  /** The account's name from the roster, when it is on it. */
  name: string | null;
}

interface Row {
  email: string;
  linked: string | null;
  method: string | null;
  linked_ok: number;
  matched: string | null;
}

const norm = (e: string) => e.trim().toLowerCase();

/** Each staff email's Slack account, without names. One D1 query. */
async function resolve(env: Env, emails: Iterable<string>): Promise<Map<string, Omit<StaffSlack, "name">>> {
  const list = [...new Set([...emails].map(norm).filter(Boolean))];
  const ids = new Map<string, Omit<StaffSlack, "name">>();
  if (!list.length) return ids;
  const { results } = await env.DB.prepare(
    `WITH want(email) AS (SELECT DISTINCT value FROM json_each(?1))
     SELECT w.email, l.slack_user_id AS linked, l.method,
       NOT EXISTS (SELECT 1 FROM slack_users d WHERE d.user_id = l.slack_user_id AND (d.deleted = 1 OR d.is_bot = 1)) AS linked_ok,
       (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(u.user_id) END FROM slack_users u
         WHERE lower(u.email) = w.email AND u.deleted = 0 AND u.is_bot = 0
           AND u.user_id NOT IN (SELECT slack_user_id FROM staff_slack_links WHERE email != w.email)) AS matched
     FROM want w LEFT JOIN staff_slack_links l ON l.email = w.email`,
  )
    .bind(JSON.stringify(list))
    .all<Row>();
  for (const r of results) {
    if (r.linked) {
      if (r.linked_ok) ids.set(r.email, { userId: r.linked, source: r.method === "admin" ? "admin" : "slack_signin" });
    } else if (r.matched) ids.set(r.email, { userId: r.matched, source: "email" });
  }
  return ids;
}

/** The Slack account of each staff email, with its roster name. Keys are lower-case emails; emails with none are left out. Two D1 queries. */
export async function staffSlackAccounts(env: Env, emails: Iterable<string>): Promise<Map<string, StaffSlack>> {
  const ids = await resolve(env, emails);
  const out = new Map<string, StaffSlack>();
  if (!ids.size) return out;
  const names = await slackNames(env, [...ids.values()].map((v) => v.userId));
  for (const [email, v] of ids) out.set(email, { ...v, name: names.get(v.userId) ?? null });
  return out;
}

/** Just the Slack user ids (for sending DMs). Keys are lower-case emails. One D1 query. */
export async function staffSlackIds(env: Env, emails: Iterable<string>): Promise<Map<string, string>> {
  return new Map([...(await resolve(env, emails))].map(([e, a]) => [e, a.userId]));
}

export async function staffSlackFor(env: Env, email: string): Promise<StaffSlack | null> {
  return (await staffSlackAccounts(env, [email])).get(norm(email)) ?? null;
}

export async function staffSlackId(env: Env, email: string): Promise<string | null> {
  return (await staffSlackIds(env, [email])).get(norm(email)) ?? null;
}

async function slackNames(env: Env, userIds: string[]): Promise<Map<string, string>> {
  if (!userIds.length) return new Map();
  const { results } = await env.DB.prepare(
    "SELECT user_id, COALESCE(NULLIF(real_name, ''), NULLIF(display_name, ''), name) AS n FROM slack_users WHERE user_id IN (SELECT value FROM json_each(?1))",
  )
    .bind(JSON.stringify([...new Set(userIds)]))
    .all<{ user_id: string; n: string | null }>();
  return new Map(results.filter((r) => r.n).map((r) => [r.user_id, r.n!]));
}

/**
 * Link a staff email to a Slack account. A Slack account belongs to one person, so a link of the
 * same Slack account to another email is replaced. Returns the email it was taken from, if any.
 */
export async function linkStaffSlack(
  env: Env,
  email: string,
  slackUserId: string,
  method: "slack_signin" | "admin",
  by: string,
): Promise<{ replaced: string | null }> {
  const e = norm(email);
  const prev = await env.DB.prepare("SELECT email FROM staff_slack_links WHERE slack_user_id = ?1 AND email != ?2")
    .bind(slackUserId, e)
    .first<{ email: string }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM staff_slack_links WHERE slack_user_id = ?1 AND email != ?2").bind(slackUserId, e),
    env.DB.prepare(
      `INSERT INTO staff_slack_links (email, slack_user_id, method, linked_by, linked_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(email) DO UPDATE SET slack_user_id = ?2, method = ?3, linked_by = ?4, linked_at = ?5`,
    ).bind(e, slackUserId, method, norm(by), Date.now()),
  ]);
  return { replaced: prev?.email ?? null };
}

/**
 * Admin links for many people in one D1 batch (one subrequest, whatever the count). Same rules as
 * linkStaffSlack: a Slack account belongs to one person, so later lines win.
 */
export async function linkStaffSlackMany(env: Env, links: { email: string; userId: string }[], by: string): Promise<void> {
  if (!links.length) return;
  const now = Date.now();
  await env.DB.batch(
    links.flatMap(({ email, userId }) => [
      env.DB.prepare("DELETE FROM staff_slack_links WHERE slack_user_id = ?1 AND email != ?2").bind(userId, norm(email)),
      env.DB.prepare(
        `INSERT INTO staff_slack_links (email, slack_user_id, method, linked_by, linked_at) VALUES (?1, ?2, 'admin', ?3, ?4)
         ON CONFLICT(email) DO UPDATE SET slack_user_id = ?2, method = 'admin', linked_by = ?3, linked_at = ?4`,
      ).bind(norm(email), userId, norm(by), now),
    ]),
  );
}

/** Remove a staff email's link (the email match, if any, applies again). Returns whether there was one. */
export async function unlinkStaffSlack(env: Env, email: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM staff_slack_links WHERE email = ?1").bind(norm(email)).run();
  return (r.meta.changes ?? 0) > 0;
}

export interface StaffSlackLinkRow {
  email: string;
  slack_user_id: string;
  method: "slack_signin" | "admin";
  linked_by: string | null;
  linked_at: number;
}

export async function listStaffSlackLinks(env: Env): Promise<StaffSlackLinkRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM staff_slack_links ORDER BY email LIMIT 500").all<StaffSlackLinkRow>();
  return results;
}

/**
 * The other direction: the staff sign-in email behind a Slack account, by the same rules. Their
 * link if the account is linked; otherwise the account's roster email, when that email resolves
 * back to this very account (so an email that is linked to another Slack account, or shared by
 * two roster accounts, is not taken). Null when the account belongs to no one we can name. The
 * caller still checks the email's role.
 */
export async function staffEmailForSlack(env: Env, slackUserId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT (SELECT email FROM staff_slack_links WHERE slack_user_id = ?1 LIMIT 1) AS linked,
            (SELECT lower(email) FROM slack_users WHERE user_id = ?1 AND deleted = 0 AND is_bot = 0) AS roster`,
  )
    .bind(slackUserId)
    .first<{ linked: string | null; roster: string | null }>();
  if (row?.linked) return norm(row.linked);
  if (!row?.roster) return null;
  return (await staffSlackId(env, row.roster)) === slackUserId ? norm(row.roster) : null;
}
