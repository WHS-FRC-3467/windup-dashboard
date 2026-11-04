/** Activity feed: response_log rows with names and event titles, newest first. */
import type { Env } from "../env";
import type { ResponseLogRow } from "../db/types";
import type { ActivityItem, ActivityKind, ActivityResponse } from "./types";

export interface ActivityQuery {
  user?: string;
  event?: string;
  from?: number;
  to?: number;
  limit: number;
  /** Return rows older than this log id (pagination cursor). */
  before?: number;
}

type Row = ResponseLogRow & {
  display_name: string | null;
  real_name: string | null;
  name: string | null;
  avatar_url: string | null;
  title: string | null;
  start_at: number | null;
};

export function activityKind(r: Pick<ResponseLogRow, "rejected" | "previous">): ActivityKind {
  if (r.rejected) return "rejected_late";
  return r.previous === null ? "first" : "changed";
}

export async function queryActivity(env: Env, q: ActivityQuery): Promise<ActivityResponse> {
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  if (q.user) where.push(`l.user_id = ${p(q.user)}`);
  if (q.event) where.push(`l.event_id = ${p(q.event)}`);
  if (q.from !== undefined) where.push(`l.at >= ${p(q.from)}`);
  if (q.to !== undefined) where.push(`l.at < ${p(q.to)}`);
  if (q.before !== undefined) {
    // Order is (at DESC, id DESC); continue strictly after the cursor row.
    const b = p(q.before);
    where.push(`(l.at < (SELECT at FROM response_log WHERE id = ${b}) OR (l.at = (SELECT at FROM response_log WHERE id = ${b}) AND l.id < ${b}))`);
  }
  const sql = `SELECT l.*, u.display_name, u.real_name, u.name, u.avatar_url, e.title, e.start_at
    FROM response_log l
    LEFT JOIN slack_users u ON u.user_id = l.user_id
    LEFT JOIN events e ON e.id = l.event_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY l.at DESC, l.id DESC
    LIMIT ${p(q.limit + 1)}`;
  const rows = (await env.DB.prepare(sql).bind(...params).all<Row>()).results;
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const items: ActivityItem[] = page.map((r) => ({
    id: r.id,
    at: r.at,
    kind: activityKind(r),
    action: r.action,
    previous: r.previous,
    source: r.source,
    late: !!r.late,
    userId: r.user_id,
    userName: r.display_name || r.real_name || r.name || r.user_id,
    avatar: r.avatar_url,
    eventId: r.event_id,
    eventTitle: r.title ?? r.event_id,
    eventStart: r.start_at ?? 0,
  }));
  return { items, nextBefore: more && page.length ? page[page.length - 1].id : null };
}
