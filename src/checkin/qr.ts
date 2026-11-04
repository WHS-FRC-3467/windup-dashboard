/**
 * Rotating QR tokens and short-lived scan tickets.
 *
 * QR token:    `${base64url(eventId)}.${slot}.${sig}`  slot = floor(now / 30s),
 *              sig = first 22 chars of HMAC(SESSION_SECRET, `qr:${eventId}:${slot}`).
 *              Accepted for the current slot and the previous 2 (<= 90 s old).
 * Scan ticket: `${base64url(JSON {e, s, x})}.${HMAC(SESSION_SECRET, `ticket:${payload}`)}`.
 *              Proves "this browser scanned a valid code at time s" for 10 minutes, so a
 *              first-time Slack sign-in that outlasts the QR rotation still counts.
 */
import type { Env } from "../env";
import { base64urlDecodeToString, base64urlEncode, hmacSign, timingSafeEqual } from "../lib/crypto";

export const QR_SLOT_MS = 30_000;
/** Previous slots still accepted (2 => up to 90 s old). */
export const QR_GRACE_SLOTS = 2;
export const TICKET_TTL_MS = 10 * 60_000;

export function qrSlot(now: number): number {
  return Math.floor(now / QR_SLOT_MS);
}

async function qrSig(env: Env, eventId: string, slot: number): Promise<string> {
  return (await hmacSign(env.SESSION_SECRET, `qr:${eventId}:${slot}`)).slice(0, 22);
}

export async function makeQrToken(env: Env, eventId: string, now: number): Promise<{ token: string; slot: number; slotEndsAt: number }> {
  const slot = qrSlot(now);
  const token = `${base64urlEncode(eventId)}.${slot}.${await qrSig(env, eventId, slot)}`;
  return { token, slot, slotEndsAt: (slot + 1) * QR_SLOT_MS };
}

/** Returns the event id and slot if the token is authentic and recent enough, else null. */
export async function verifyQrToken(env: Env, token: string | null | undefined, now: number): Promise<{ eventId: string; slot: number } | null> {
  if (!token || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encId, slotStr, sig] = parts;
  if (!/^\d{1,15}$/.test(slotStr)) return null;
  const slot = Number(slotStr);
  const cur = qrSlot(now);
  if (slot > cur || slot < cur - QR_GRACE_SLOTS) return null;
  let eventId: string;
  try {
    eventId = base64urlDecodeToString(encId);
  } catch {
    return null;
  }
  if (!eventId) return null;
  const expected = await qrSig(env, eventId, slot);
  if (!timingSafeEqual(sig, expected)) return null;
  return { eventId, slot };
}

export interface ScanTicket {
  eventId: string;
  scannedAt: number;
  exp: number;
}

export async function makeScanTicket(env: Env, eventId: string, scannedAt: number): Promise<string> {
  const payload = base64urlEncode(JSON.stringify({ e: eventId, s: scannedAt, x: scannedAt + TICKET_TTL_MS }));
  return `${payload}.${await hmacSign(env.SESSION_SECRET, `ticket:${payload}`)}`;
}

export async function verifyScanTicket(env: Env, ticket: string | null | undefined, now: number): Promise<ScanTicket | null> {
  if (!ticket || ticket.length > 1024) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!timingSafeEqual(sig, await hmacSign(env.SESSION_SECRET, `ticket:${payload}`))) return null;
  try {
    const p = JSON.parse(base64urlDecodeToString(payload)) as { e?: unknown; s?: unknown; x?: unknown };
    if (typeof p.e !== "string" || typeof p.s !== "number" || typeof p.x !== "number") return null;
    if (p.x < now) return null;
    return { eventId: p.e, scannedAt: p.s, exp: p.x };
  } catch {
    return null;
  }
}
