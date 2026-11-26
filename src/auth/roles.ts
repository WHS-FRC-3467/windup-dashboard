/**
 * Dashboard role for a Google account: the email lists (access.admins / access.viewers) plus
 * Google Workspace groups (access.admin_groups / access.mentor_groups).
 *
 * Group answers are cached in D1 (`group_member_cache`) for GROUP_CACHE_MS, so removing someone
 * from a group takes effect within that time. If Google can't answer, the last answer is used for
 * up to STALE_OK_MS; with no answer at all the person is treated as not in the group.
 */
import type { Env } from "../env";
import type { GroupTestResult } from "../api/types";
import { groupsActAs, roleForEmail, type AppConfig, type Role } from "../config/schema";
import { checkGroupMember, isGroupMember } from "../google/groups";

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
    await remember(env, g, e, isMember);
    return isMember;
  } catch (err) {
    console.error(`Google group check failed for ${g}`, err);
    return !!row && now - row.checked_at < STALE_OK_MS && row.is_member === 1;
  }
}

async function remember(env: Env, group: string, email: string, isMember: boolean): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO group_member_cache (group_email, member_email, is_member, checked_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (group_email, member_email) DO UPDATE SET is_member = excluded.is_member, checked_at = excluded.checked_at`,
  )
    .bind(group, email, isMember ? 1 : 0, Date.now())
    .run();
}

/**
 * Settings → "Test group access": ask Google now (no cache) whether `email` is in each configured
 * group, and report Google's error with a plain-language hint when it can't answer. Answers update
 * the cache, so a fixed setup takes effect for that person straight away.
 */
export async function testGroupAccess(env: Env, cfg: AppConfig, email: string): Promise<GroupTestResult> {
  const e = email.trim().toLowerCase();
  const actAs = groupsActAs(cfg) ?? null;
  const listed = roleForEmail(cfg, e);
  const wanted = [
    ...cfg.access.admin_groups.map((g) => ({ group: g.trim().toLowerCase(), grants: "admin" as const })),
    ...cfg.access.mentor_groups.map((g) => ({ group: g.trim().toLowerCase(), grants: "mentor" as const })),
  ];
  const groups: GroupTestResult["groups"] = [];
  for (const { group, grants } of wanted) {
    if (!actAs) {
      groups.push({ group, grants, status: "error", error: "No account to read groups as.", hint: "Set “Read groups as” (or “Edit the calendar as”)." });
      continue;
    }
    try {
      const r = await checkGroupMember(env, actAs, group, e);
      if (r.groupNotFound) {
        groups.push({ group, grants, status: "group_not_found", hint: "Google has no group with this address. Check the spelling, and that it's a group, not a person." });
      } else {
        await remember(env, group, e, r.isMember);
        groups.push({ group, grants, status: r.isMember ? "member" : "not_member" });
      }
    } catch (err) {
      const error = String((err as Error)?.message ?? err).slice(0, 600);
      groups.push({ group, grants, status: "error", error, hint: hintFor(error, actAs) });
    }
  }
  const inGroup = (g: "admin" | "mentor") => groups.some((x) => x.grants === g && x.status === "member");
  const role: Role | null = listed === "admin" || inGroup("admin") ? "admin" : listed ?? (inGroup("mentor") ? "mentor" : null);
  return { email: e, actAs, listed, role, groups };
}

function hintFor(error: string, actAs: string): string | undefined {
  if (/unauthorized_client/i.test(error))
    return "Google won't let the bot act with the group scope. Check that the service account's domain-wide delegation entry lists https://www.googleapis.com/auth/admin.directory.group.member.readonly (a new scope can take up to an hour to apply).";
  if (/invalid_grant/i.test(error)) return `Google didn't accept ${actAs} as the account to act as. It must be an active user in your Workspace domain.`;
  if (/accessNotConfigured|has not been used|is disabled|SERVICE_DISABLED/i.test(error))
    return "Turn on the Admin SDK API in the Google Cloud project that owns the service account.";
  if (/\b403\b|Not Authorized/i.test(error)) return `${actAs} isn't allowed to read this group's members. Use a Workspace super admin, or give it an admin role that can read groups.`;
  return undefined;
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
