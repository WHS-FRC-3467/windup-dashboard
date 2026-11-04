/** slack_users cache helpers. */
import type { Env } from "../env";
import type { SlackClient, SlackUser } from "./api";

const CHUNK = 50;

function userStmt(env: Env, u: SlackUser, now: number) {
  return env.DB.prepare(
    `INSERT INTO slack_users (user_id, name, real_name, display_name, email, avatar_url, is_bot, deleted, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(user_id) DO UPDATE SET name = ?2, real_name = ?3, display_name = ?4, email = ?5, avatar_url = ?6,
       is_bot = ?7, deleted = ?8, updated_at = ?9`,
  ).bind(
    u.id,
    u.name ?? null,
    u.real_name || u.profile?.real_name || null,
    u.profile?.display_name || null,
    u.profile?.email || null,
    u.profile?.image_72 || null,
    u.is_bot || u.id === "USLACKBOT" ? 1 : 0,
    u.deleted ? 1 : 0,
    now,
  );
}

export async function upsertSlackUsers(env: Env, users: SlackUser[], now = Date.now()): Promise<void> {
  for (let i = 0; i < users.length; i += CHUNK) {
    await env.DB.batch(users.slice(i, i + CHUNK).map((u) => userStmt(env, u, now)));
  }
}

/** Make sure a user is in slack_users (fetching users.info if not). Errors are logged, not thrown. */
export async function ensureSlackUser(env: Env, client: SlackClient, userId: string): Promise<void> {
  const row = await env.DB.prepare("SELECT 1 AS x FROM slack_users WHERE user_id = ?1").bind(userId).first();
  if (row) return;
  try {
    const r = await client.usersInfo(userId);
    await upsertSlackUsers(env, [r.user]);
  } catch (e) {
    console.error(`ensureSlackUser(${userId}) failed`, e);
  }
}
