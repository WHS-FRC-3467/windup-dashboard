/**
 * Google Workspace group membership (Admin SDK Directory API), for dashboard roles that come from
 * a group (access.admin_groups / access.mentor_groups). The service account acts as a Workspace
 * admin through domain-wide delegation of the read-only group-member scope; see docs/SETUP.md.
 */
import type { Env } from "../env";
import { googleFetch, SCOPES } from "./auth";

const DIRECTORY = "https://admin.googleapis.com/admin/directory/v1/groups";

/**
 * Is `email` a member of `group`? Nested groups count. Throws when Google can't answer (no
 * delegation, API off, outage), so the caller can fall back to its last known answer.
 */
export async function isGroupMember(env: Env, actAs: string, group: string, email: string): Promise<boolean> {
  return (await checkGroupMember(env, actAs, group, email)).isMember;
}

/** Like isGroupMember, and also says when Google doesn't know the group (a typo, or not a group). */
export async function checkGroupMember(env: Env, actAs: string, group: string, email: string): Promise<{ isMember: boolean; groupNotFound: boolean }> {
  const base = `${DIRECTORY}/${encodeURIComponent(group)}`;
  const opts = { subject: actAs };
  const res = await googleFetch(env, [SCOPES.groupMembersRead], `${base}/hasMember/${encodeURIComponent(email)}`, {}, opts);
  if (res.ok) return { isMember: ((await res.json()) as { isMember?: boolean }).isMember === true, groupNotFound: false };
  const why = await res.text();
  if (res.status !== 400 && res.status !== 404) throw new Error(`Admin SDK hasMember(${group}) failed ${res.status}: ${why}`);

  // hasMember answers 400/404 for some addresses outside the domain (e.g. personal Gmail);
  // members.get still finds them when they are direct members.
  const got = await googleFetch(env, [SCOPES.groupMembersRead], `${base}/members/${encodeURIComponent(email)}`, {}, opts);
  if (got.ok) return { isMember: ((await got.json()) as { status?: string }).status !== "SUSPENDED", groupNotFound: false };
  const why2 = await got.text();
  if (got.status === 404) {
    const groupNotFound = /groupKey/i.test(why2) || /groupKey/i.test(why);
    if (groupNotFound) console.warn(`Google group ${group} was not found: ${why2}`);
    return { isMember: false, groupNotFound };
  }
  throw new Error(`Admin SDK members.get(${group}) failed ${got.status}: ${why2}`);
}
