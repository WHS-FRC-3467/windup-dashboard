/**
 * Google Drive (Shared Drive) helpers for permission slips, using the service account.
 * Per-event folders "<YYYY-MM-DD> <title>" are created under config slips.drive_parent_folder.
 */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import type { EventRow } from "../db/types";
import { googleFetch, SCOPES } from "./auth";
import { isoDate } from "../lib/time";

const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const PERMISSION_HINT = "Add the service account to the Shared Drive as Content manager.";

/** Escape a value for use inside a single-quoted Drive query string literal. */
export function escapeDriveQuery(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/** Folder name for an event: "<YYYY-MM-DD> <title>" without slashes/backslashes/double quotes, <= 100 chars. */
export function eventFolderName(tz: string, ev: Pick<EventRow, "start_at" | "title">): string {
  return `${isoDate(tz, ev.start_at)} ${ev.title}`
    .replace(/[\/\\"“”]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100)
    .trim();
}

async function driveError(res: Response, what: string): Promise<Error> {
  const text = await res.text().catch(() => "");
  let detail = text;
  try {
    detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
  } catch {
    /* not JSON */
  }
  const hint = res.status === 403 || res.status === 404 ? ` ${PERMISSION_HINT}` : "";
  return new Error(`Google Drive ${what} failed (${res.status}): ${detail.slice(0, 300)}.${hint}`);
}

/** Return the event's slip folder id, creating "<YYYY-MM-DD> <title>" under slips.drive_parent_folder if needed (stores events.slip_folder_id). */
export async function ensureEventFolder(env: Env, cfg: AppConfig, ev: EventRow): Promise<string> {
  if (ev.slip_folder_id) return ev.slip_folder_id;
  const parent = cfg.slips?.drive_parent_folder;
  if (!parent) throw new Error("slips.drive_parent_folder is not set in the config.");
  const name = eventFolderName(cfg.timezone, ev);

  const q = `'${escapeDriveQuery(parent)}' in parents and name = '${escapeDriveQuery(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const qs = new URLSearchParams({
    q,
    fields: "files(id,name)",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    corpora: "allDrives",
    pageSize: "10",
  });
  const search = await googleFetch(env, [SCOPES.drive], `${DRIVE_API}?${qs}`);
  if (!search.ok) throw await driveError(search, "folder search");
  const found = ((await search.json()) as { files?: { id: string }[] }).files ?? [];

  let id = found[0]?.id;
  if (!id) {
    const res = await googleFetch(env, [SCOPES.drive], `${DRIVE_API}?supportsAllDrives=true&fields=id`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
    });
    if (!res.ok) throw await driveError(res, "folder create");
    id = ((await res.json()) as { id: string }).id;
  }
  await env.DB.prepare("UPDATE events SET slip_folder_id = ?1 WHERE id = ?2").bind(id, ev.id).run();
  ev.slip_folder_id = id;
  return id;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Upload bytes into a Shared Drive folder; returns the Drive file id. */
export async function uploadToDrive(env: Env, folderId: string, name: string, mimeType: string, bytes: ArrayBuffer): Promise<string> {
  const boundary = `ww_${crypto.randomUUID().replace(/-/g, "")}`;
  const enc = new TextEncoder();
  const meta = JSON.stringify({ name, parents: [folderId], mimeType });
  const body = concatBytes([
    enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`),
    enc.encode(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    new Uint8Array(bytes),
    enc.encode(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await googleFetch(env, [SCOPES.drive], `${DRIVE_UPLOAD}?uploadType=multipart&supportsAllDrives=true&fields=id`, {
    method: "POST",
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw await driveError(res, "upload");
  return ((await res.json()) as { id: string }).id;
}
