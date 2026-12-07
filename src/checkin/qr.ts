/**
 * Rotating QR tokens and short-lived scan tickets.
 *
 * QR token:    `${base64url(eventId)}.${slot}.${sig}`  slot = floor(now / rotation), where rotation is
 *              config qr.rotation_seconds (default 30 s),
 *              sig = first 22 chars of HMAC(SESSION_SECRET, `qr:${rotationMs}:${eventId}:${slot}`).
 *              Accepted for the current slot and enough previous slots to cover >= 60 s
 *              (30 s rotation => previous 2, i.e. up to 90 s old).
 * Scan ticket: `${base64url(JSON {e, s, x, b})}.${HMAC(SESSION_SECRET, `ticket:${payload}`)}`.
 *              Proves "this browser scanned a valid code at time s" for 10 minutes, so a
 *              first-time Slack sign-in that outlasts the QR rotation still counts.
 *              `b` ties it to the browser that scanned: it is the HMAC of a random value kept in
 *              that browser's HttpOnly cookie (SCAN_COOKIE), so the ticket link is useless when
 *              passed to someone else.
 */
import type { Env } from "../env";
import { base64urlDecodeToString, base64urlEncode, hmacSign, timingSafeEqual } from "../lib/crypto";

/** Default rotation (config qr.rotation_seconds). */
export const QR_SLOT_MS = 30_000;
/** A scanned code stays valid for at least this long after it stops being displayed. */
export const QR_MIN_GRACE_MS = 60_000;

/** Number of previous slots still accepted for a given rotation length. */
export function qrGraceSlots(rotationMs: number): number {
  return Math.max(1, Math.ceil(QR_MIN_GRACE_MS / rotationMs));
}
export const TICKET_TTL_MS = 10 * 60_000;
/** Cookie holding the scanning browser's random value for its scan ticket (path /checkin). */
export const SCAN_COOKIE = "att_scan";

export function qrSlot(now: number, rotationMs = QR_SLOT_MS): number {
  return Math.floor(now / rotationMs);
}

async function qrSig(env: Env, eventId: string, slot: number, rotationMs: number): Promise<string> {
  // rotationMs is signed too, so changing the setting invalidates codes from the old schedule.
  return (await hmacSign(env.SESSION_SECRET, `qr:${rotationMs}:${eventId}:${slot}`)).slice(0, 22);
}

export async function makeQrToken(
  env: Env,
  eventId: string,
  now: number,
  rotationMs = QR_SLOT_MS,
): Promise<{ token: string; slot: number; slotEndsAt: number; rotationMs: number }> {
  const slot = qrSlot(now, rotationMs);
  const token = `${base64urlEncode(eventId)}.${slot}.${await qrSig(env, eventId, slot, rotationMs)}`;
  return { token, slot, slotEndsAt: (slot + 1) * rotationMs, rotationMs };
}

/** Returns the event id and slot if the token is authentic and recent enough, else null. */
export async function verifyQrToken(
  env: Env,
  token: string | null | undefined,
  now: number,
  rotationMs = QR_SLOT_MS,
): Promise<{ eventId: string; slot: number } | null> {
  if (!token || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encId, slotStr, sig] = parts;
  if (!/^\d{1,15}$/.test(slotStr)) return null;
  const slot = Number(slotStr);
  const cur = qrSlot(now, rotationMs);
  if (slot > cur || slot < cur - qrGraceSlots(rotationMs)) return null;
  let eventId: string;
  try {
    eventId = base64urlDecodeToString(encId);
  } catch {
    return null;
  }
  if (!eventId) return null;
  const expected = await qrSig(env, eventId, slot, rotationMs);
  if (!timingSafeEqual(sig, expected)) return null;
  return { eventId, slot };
}

export interface ScanTicket {
  eventId: string;
  scannedAt: number;
  exp: number;
}

function browserMark(env: Env, browser: string): Promise<string> {
  return hmacSign(env.SESSION_SECRET, `scan-browser:${browser}`);
}

/** `browser` is the random value stored in the scanning browser's SCAN_COOKIE. */
export async function makeScanTicket(env: Env, eventId: string, scannedAt: number, browser: string): Promise<string> {
  const payload = base64urlEncode(JSON.stringify({ e: eventId, s: scannedAt, x: scannedAt + TICKET_TTL_MS, b: await browserMark(env, browser) }));
  return `${payload}.${await hmacSign(env.SESSION_SECRET, `ticket:${payload}`)}`;
}

/** Valid only with the SCAN_COOKIE value of the browser the ticket was made for. */
export async function verifyScanTicket(env: Env, ticket: string | null | undefined, now: number, browser: string | null | undefined): Promise<ScanTicket | null> {
  if (!ticket || ticket.length > 1024 || !browser) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!timingSafeEqual(sig, await hmacSign(env.SESSION_SECRET, `ticket:${payload}`))) return null;
  try {
    const p = JSON.parse(base64urlDecodeToString(payload)) as { e?: unknown; s?: unknown; x?: unknown; b?: unknown };
    if (typeof p.e !== "string" || typeof p.s !== "number" || typeof p.x !== "number" || typeof p.b !== "string") return null;
    if (p.x < now) return null;
    if (!timingSafeEqual(p.b, await browserMark(env, browser))) return null;
    return { eventId: p.e, scannedAt: p.s, exp: p.x };
  } catch {
    return null;
  }
}
