import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { audienceFor, eventTypeById } from "../config/schema";

/**
 * Slack user ids expected to respond to events of this type: members of the type's audience
 * user groups (cached in usergroup_members), minus roster.exclude_slack_users, bots and deleted users.
 */
export async function getExpectedResponders(env: Env, cfg: AppConfig, typeId: string): Promise<string[]> {
  const type = eventTypeById(cfg, typeId);
  if (!type) return [];
  const groups = audienceFor(cfg, type);
  if (groups.length === 0) return [];
  const placeholders = groups.map((_, i) => `?${i + 1}`).join(",");
  const r = await env.DB.prepare(
    `SELECT DISTINCT m.user_id AS user_id FROM usergroup_members m
     LEFT JOIN slack_users u ON u.user_id = m.user_id
     WHERE m.usergroup_id IN (${placeholders}) AND COALESCE(u.is_bot, 0) = 0 AND COALESCE(u.deleted, 0) = 0
     ORDER BY m.user_id`,
  )
    .bind(...groups)
    .all<{ user_id: string }>();
  const exclude = new Set(cfg.roster.exclude_slack_users);
  return r.results.map((x) => x.user_id).filter((u) => !exclude.has(u));
}

/**
 * Whether this person must hand in a permission slip for events of this type.
 * Only expected responders (the type's student user groups) need one; mentors, parents and
 * other non-roster people who RSVP are tracked but never asked. If the roster is empty
 * (groups not configured or not synced yet) everyone who attends is asked, so slips are
 * never skipped silently.
 */
export function slipRequiredFor(expected: ReadonlySet<string> | readonly string[], userId: string): boolean {
  const set = expected instanceof Set ? expected : new Set(expected as readonly string[]);
  return set.size === 0 || set.has(userId);
}
