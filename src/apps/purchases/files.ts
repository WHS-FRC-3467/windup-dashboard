/**
 * Receipts and invoices in the Shared Drive: <purchases.drive_folder_id>/<season>/Orders and
 * /Reimbursements. Uploads are off while drive_folder_id is empty.
 */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError } from "../../api/http";
import { escapeDriveQuery, uploadToDrive } from "../../google/drive";
import { googleFetch, SCOPES } from "../../google/auth";
import { seasonFor } from "./db";

const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const OK_TYPES = /^(image\/(jpeg|png|heic|heif|webp|gif)|application\/pdf)$/;

export const receiptsEnabled = (cfg: AppConfig) => !!cfg.purchases.drive_folder_id.trim();

/** Find or create a child folder by name. */
async function childFolder(env: Env, parent: string, name: string): Promise<string> {
  const q = `'${escapeDriveQuery(parent)}' in parents and name = '${escapeDriveQuery(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
  const qs = new URLSearchParams({ q, fields: "files(id)", supportsAllDrives: "true", includeItemsFromAllDrives: "true", corpora: "allDrives", pageSize: "5" });
  const res = await googleFetch(env, [SCOPES.drive], `${DRIVE_API}?${qs}`);
  if (!res.ok) throw new Error(`Drive folder search failed (${res.status}). Add the service account to the Shared Drive as Content manager.`);
  const found = ((await res.json()) as { files?: { id: string }[] }).files?.[0]?.id;
  if (found) return found;
  const create = await googleFetch(env, [SCOPES.drive], `${DRIVE_API}?supportsAllDrives=true&fields=id`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
  });
  if (!create.ok) throw new Error(`Drive folder create failed (${create.status}).`);
  return ((await create.json()) as { id: string }).id;
}

const safeName = (s: string) => s.replace(/[\/\\"“”]/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);

/** Read the multipart "file" field and check it. */
export async function readUpload(req: Request): Promise<File> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new ApiError(400, "bad_request", "Send the file as multipart form data (field \"file\").");
  }
  const f = form.get("file");
  if (!f || typeof f === "string") throw new ApiError(400, "bad_request", "No file was attached.");
  if (f.size > MAX_UPLOAD_BYTES) throw new ApiError(400, "bad_request", "That file is over 15 MB.");
  if (!OK_TYPES.test(f.type)) throw new ApiError(400, "bad_request", "Upload a photo (JPG, PNG, HEIC) or a PDF.");
  return f;
}

/** Upload a receipt into <root>/<season>/<sub>; returns the Drive file id and the stored name. */
export async function uploadReceipt(env: Env, cfg: AppConfig, sub: "Orders" | "Reimbursements", label: string, file: File, when = Date.now()): Promise<{ id: string; name: string }> {
  if (!receiptsEnabled(cfg)) throw new ApiError(409, "receipts_off", "Receipt uploads are off until an admin sets the receipts folder in Settings.");
  const season = await childFolder(env, cfg.purchases.drive_folder_id.trim(), `Purchases ${seasonFor(cfg, when).label}`);
  const folder = await childFolder(env, season, sub);
  const ext = /\.[a-z0-9]{2,5}$/i.exec(file.name)?.[0] ?? (file.type === "application/pdf" ? ".pdf" : ".jpg");
  const name = `${safeName(label)}${ext}`;
  const id = await uploadToDrive(env, folder, name, file.type, await file.arrayBuffer());
  return { id, name };
}
