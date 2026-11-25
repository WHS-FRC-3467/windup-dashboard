/**
 * Dashboard role for a Google account: the email lists (access.admins / access.viewers) plus
 * Google Workspace groups (access.admin_groups / access.mentor_groups).
 *
 * Group answers are cached in D1 (`group_member_cache`) for GROUP_CACHE_MS, so removing someone
 * from a group takes effect within that time. If Google can't answer, the last answer is used for
 * up to STALE_OK_MS; with no answer at all the person is treated as not in the group.
 */
import type { Env } from "../env";
import { groupsActAs, roleForEmail, type AppConfig, type Role } from "../config/schema";
import { isGroupMember } from "../google/groups";

export const GROUP_CACHE_MS = 15 * 60_000;
const STALE_OK_MS = 24 * 3_600_000;
/** Cache rows older than this are deleted by the daily purge. */
export const GROUP_CACHE_KEEP_MS = 7 * 86_400_000;

const inflight = new Map<string, Promise<boolean>>();

export async function resolveRole(env: Env, cfg: AppConfig, email: string): Promise<Role | null> {
  const listed = roleForEmail(cfg, email);
  if (listed === "admin") return "admin";
  if (await inAnyGroup(env, cfg, cfg.access.admin_groups, email)) return "admin";
  if (listed) return listed;
  if (await inAnyGroup(env, cfg, cfg.access.mentor_groups, email)) return "mentor";
  return null;
}

async function inAnyGroup(env: Env, cfg: AppConfig, groups: string[], email: string): Promise<boolean> {
  if (!groups.length) return false;
  const actAs = groupsActAs(cfg);
  if (!actAs) return false;
  const answers = await Promise.all(groups.map((g) => memberOf(env, actAs, g, email)));
  return answers.some(Boolean);
}

async function memberOf(env: Env, actAs: string, group: string, email: string): Promise<boolean> {
  const g = group.trim().toLowerCase();
  const e = email.trim().toLowerCase();
  const now = Date.now();
  const row = await env.DB.prepare("SELECT is_member, checked_at FROM group_member_cache WHERE group_email = ?1 AND member_email = ?2")
    .bind(g, e)
    .first<{ is_member: number; checked_at: number }>();
  if (row && now - row.checked_at < GROUP_CACHE_MS) return row.is_member === 1;

  // A dashboard page fires several API calls at once; ask Google once per isolate.
  const key = `${actAs}\u0000${g}\u0000${e}`;
  let p = inflight.get(key);
  if (!p) {
    p = isGroupMember(env, actAs, g, e).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  try {
    const isMember = await p;
    await env.DB.prepare(
      `INSERT INTO group_member_cache (group_email, member_email, is_member, checked_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (group_email, member_email) DO UPDATE SET is_member = excluded.is_member, checked_at = excluded.checked_at`,
    )
      .bind(g, e, isMember ? 1 : 0, Date.now())
      .run();
    return isMember;
  } catch (err) {
    console.error(`Google group check failed for ${g}`, err);
    return !!row && now - row.checked_at < STALE_OK_MS && row.is_member === 1;
  }
}

/** Emails seen as members of the configured groups (from the cache), e.g. to list their connections. */
export async function knownGroupMembers(env: Env, cfg: AppConfig): Promise<string[]> {
  const groups = [...cfg.access.admin_groups, ...cfg.access.mentor_groups].map((g) => g.trim().toLowerCase());
  if (!groups.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT member_email FROM group_member_cache WHERE is_member = 1 AND group_email IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify(groups))
    .all<{ member_email: string }>();
  return results.map((r) => r.member_email);
}
