/**
 * The two name lists on the QR display ("Coming" and "Checked in"), shown when `qr.show_names`
 * is on. Names are shortened to first name + last initial because the screen is public.
 */
import type { AppEnv } from "../env";
import type { QrBoardPerson } from "../api/types";

type NameRow = { user_id: string; real_name: string | null; display_name: string | null; name: string | null; avatar_url: string | null };

/** "Ada Lovelace" -> "Ada L.", "Ada" -> "Ada", "Mary Jo van Dyke" -> "Mary D.". */
export function shortName(full: string): string {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  const last = parts[parts.length - 1];
  return `${parts[0]} ${last[0].toUpperCase()}.`;
}

function fullName(r: NameRow): string {
  return (r.real_name || r.display_name || r.name || "").trim();
}

/** Short names for everyone listed; people whose short names collide get their full name instead. */
export function shortNames(rows: NameRow[]): Map<string, string> {
  const short = new Map<string, string>();
  const uses = new Map<string, number>();
  for (const r of rows) {
    const s = shortName(fullName(r)) || "Team member";
    short.set(r.user_id, s);
    uses.set(s, (uses.get(s) ?? 0) + 1);
  }
  for (const r of rows) {
    const s = short.get(r.user_id)!;
    const full = fullName(r);
    if ((uses.get(s) ?? 0) > 1 && full) short.set(r.user_id, full);
  }
  return short;
}

/**
 * People who said they'll attend but haven't checked in (alphabetical), and people who have
 * checked in (newest first). One D1 batch, so it costs a single subrequest per poll. With `photos`,
 * each person carries their Slack profile picture URL (synced with the roster, so no Slack call here).
 */
export async function loadBoard(
  env: AppEnv["Bindings"],
  eventId: string,
  photos = false,
): Promise<{ expected: QrBoardPerson[]; checkedIn: QrBoardPerson[] }> {
  const [exp, chk] = await env.DB.batch([
    env.DB.prepare(
      `SELECT r.user_id, u.real_name, u.display_name, u.name, u.avatar_url
         FROM responses r LEFT JOIN slack_users u ON u.user_id = r.user_id
        WHERE r.event_id = ?1 AND r.status = 'attending'
          AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.event_id = r.event_id AND c.user_id = r.user_id)`,
    ).bind(eventId),
    env.DB.prepare(
      `SELECT c.user_id, u.real_name, u.display_name, u.name, u.avatar_url, c.checked_in_at, c.late
         FROM checkins c LEFT JOIN slack_users u ON u.user_id = c.user_id
        WHERE c.event_id = ?1
        ORDER BY c.checked_in_at DESC, c.user_id`,
    ).bind(eventId),
  ]);
  const expRows = (exp.results ?? []) as NameRow[];
  const chkRows = (chk.results ?? []) as (NameRow & { checked_in_at: number; late: number })[];
  const names = shortNames([...expRows, ...chkRows]);
  const photo = (r: NameRow) => (photos ? { photo: r.avatar_url || null } : {});
  const expected = expRows
    .map((r) => ({ id: r.user_id, name: names.get(r.user_id)!, ...photo(r) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const checkedIn = chkRows.map((r) => ({ id: r.user_id, name: names.get(r.user_id)!, ...photo(r), at: r.checked_in_at, late: !!r.late }));
  return { expected, checkedIn };
}
