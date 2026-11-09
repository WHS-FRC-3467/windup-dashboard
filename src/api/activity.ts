/**
 * Activity feed: RSVP changes (response_log), permission slip events (slip_log) and, only when
 * asked (dms: true), every Slack DM the bot sent (dm_log), merged and ordered newest first, with
 * names and event titles.
 *
 * Pagination uses an opaque cursor "<at>_<src>_<id>" (src: r = response_log, s = slip_log,
 * d = dm_log) matching the sort order (at DESC, src DESC, id DESC).
 */
import type { Env } from "../env";
import type { ActivityItem, ActivityKind, ActivityResponse, Rsvp } from "./types";
import { DM_KINDS, type DmKind } from "../slack/dmLog";

export interface ActivityQuery {
  user?: string;
  event?: string;
  from?: number;
  to?: number;
  limit: number;
  /** Cursor from a previous page's `nextBefore`. */
  before?: string;
  /** Include the bot's DMs (hidden by default). */
  dms?: boolean;
}

type Src = "r" | "s" | "d";

interface Row {
  src: Src;
  id: number;
  event_id: string | null;
  user_id: string;
  at: number;
  action: string;
  previous: Rsvp | null;
  source: string | null;
  late: number;
  rejected: number;
  files: number | null;
  note: string | null;
  by_email: string | null;
  dm_kind: string | null;
  dm_text: string | null;
  dm_ok: number | null;
  dm_error: string | null;
  display_name: string | null;
  real_name: string | null;
  name: string | null;
  avatar_url: string | null;
  title: string | null;
  start_at: number | null;
}

export function activityKind(r: { rejected: number; previous: string | null }): ActivityKind {
  if (r.rejected) return "rejected_late";
  return r.previous === null ? "first" : "changed";
}

const SLIP_KINDS: Record<string, ActivityKind> = {
  submitted: "slip_submitted",
  verified: "slip_verified",
  paper: "slip_paper",
  rejected: "slip_rejected",
  cleared: "slip_cleared",
};

export const CURSOR_RE = /^(\d{1,15})_([rsd])_(\d{1,15})$/;

export function parseCursor(s: string | undefined): { at: number; src: Src; id: number } | null {
  const m = s ? CURSOR_RE.exec(s) : null;
  return m ? { at: Number(m[1]), src: m[2] as Src, id: Number(m[3]) } : null;
}

export function dmLabel(kind: string): string {
  return DM_KINDS[kind as DmKind] ?? kind;
}

export async function queryActivity(env: Env, q: ActivityQuery): Promise<ActivityResponse> {
  const where: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `?${params.length}`;
  };
  if (q.user) where.push(`a.user_id = ${p(q.user)}`);
  if (q.event) where.push(`a.event_id = ${p(q.event)}`);
  if (q.from !== undefined) where.push(`a.at >= ${p(q.from)}`);
  if (q.to !== undefined) where.push(`a.at < ${p(q.to)}`);
  const cur = parseCursor(q.before);
  if (cur) {
    const at = p(cur.at);
    const src = p(cur.src);
    const id = p(cur.id);
    where.push(`(a.at < ${at} OR (a.at = ${at} AND (a.src < ${src} OR (a.src = ${src} AND a.id < ${id}))))`);
  }
  const sql = `SELECT a.*, u.display_name, u.real_name, u.name, u.avatar_url, e.title, e.start_at
    FROM (
      SELECT 'r' AS src, id, event_id, user_id, at, action, previous, source, late, rejected,
             NULL AS files, NULL AS note, NULL AS by_email, NULL AS dm_kind, NULL AS dm_text, NULL AS dm_ok, NULL AS dm_error
        FROM response_log
      UNION ALL
      SELECT 's' AS src, id, event_id, user_id, at, action, NULL, NULL, 0, 0, files, note, by_email, NULL, NULL, NULL, NULL
        FROM slip_log
      ${
        q.dms
          ? `UNION ALL
      SELECT 'd' AS src, id, event_id, user_id, at, 'dm', NULL, NULL, 0, 0, NULL, NULL, NULL, kind, text, ok, error
        FROM dm_log`
          : ""
      }
    ) a
    LEFT JOIN slack_users u ON u.user_id = a.user_id
    LEFT JOIN events e ON e.id = a.event_id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY a.at DESC, a.src DESC, a.id DESC
    LIMIT ${p(q.limit + 1)}`;
  const rows = (await env.DB.prepare(sql).bind(...params).all<Row>()).results;
  const more = rows.length > q.limit;
  const page = rows.slice(0, q.limit);
  const items: ActivityItem[] = page.map((r) => {
    const base = {
      key: `${r.src}${r.id}`,
      id: r.id,
      at: r.at,
      userId: r.user_id,
      userName: r.display_name || r.real_name || r.name || r.user_id,
      avatar: r.avatar_url,
      eventId: r.event_id,
      eventTitle: r.title ?? r.event_id,
      eventStart: r.start_at ?? 0,
      dm: null,
    };
    if (r.src === "d") {
      return {
        ...base,
        kind: "dm" as const,
        action: null,
        previous: null,
        source: "bot",
        late: false,
        slip: null,
        dm: { kind: r.dm_kind ?? "other", label: dmLabel(r.dm_kind ?? "other"), text: r.dm_text ?? "", ok: !!r.dm_ok, error: r.dm_error },
      };
    }
    if (r.src === "s") {
      return {
        ...base,
        kind: SLIP_KINDS[r.action] ?? "slip_submitted",
        action: null,
        previous: null,
        source: r.by_email ? "dashboard" : "slack",
        late: false,
        slip: { files: r.files, note: r.note, by: r.by_email },
      };
    }
    return {
      ...base,
      kind: activityKind(r),
      action: r.action as Rsvp,
      previous: r.previous,
      source: r.source ?? "channel",
      late: !!r.late,
      slip: null,
    };
  });
  const last = page[page.length - 1];
  return { items, nextBefore: more && last ? `${last.at}_${last.src}_${last.id}` : null };
}
