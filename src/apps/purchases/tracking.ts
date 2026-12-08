/**
 * Automatic shipment tracking via the 17TRACK API v2.2 (optional secret SEVENTEENTRACK_API_KEY).
 * Numbers are registered once (this uses the account's monthly quota) and polled every 2 h by the
 * `purchases-tracking` job until delivered. Without the key, status is set by hand.
 */
import type { Env } from "../../env";
import type { ShipmentStatus } from "./types";
import type { ShipmentRow } from "./db";

const API = "https://api.17track.net/track/v2.2";
const POLL_EVERY_MS = 2 * 3_600_000;
const STOP_AFTER_MS = 60 * 86_400_000;

export const trackingAuto = (env: Env) => !!env.SEVENTEENTRACK_API_KEY;

/** 17TRACK's main status → ours. */
export function mapStatus(s: string | null | undefined): ShipmentStatus {
  switch (s) {
    case "InfoReceived":
      return "info_received";
    case "InTransit":
    case "AvailableForPickup":
      return s === "AvailableForPickup" ? "out_for_delivery" : "in_transit";
    case "OutForDelivery":
      return "out_for_delivery";
    case "Delivered":
      return "delivered";
    case "DeliveryFailure":
    case "Exception":
      return "exception";
    case "Expired":
      return "expired";
    default:
      return "unknown";
  }
}

async function call(env: Env, path: string, body: unknown): Promise<any> {
  const res = await fetch(`${API}/${path}`, {
    method: "POST",
    headers: { "17token": env.SEVENTEENTRACK_API_KEY!, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`17TRACK ${path} HTTP ${res.status}`);
  const json = (await res.json()) as any;
  if (json?.code !== 0) throw new Error(`17TRACK ${path} code ${json?.code}`);
  return json.data;
}

export interface TrackInfo {
  status: ShipmentStatus;
  lastEvent: string | null;
  lastLocation: string | null;
  eta: string | null;
  deliveredAt: number | null;
}

/** Parse one accepted entry of a gettrackinfo response. */
export function parseTrackInfo(entry: any): TrackInfo {
  const info = entry?.track_info ?? {};
  const status = mapStatus(info.latest_status?.status);
  const ev = info.latest_event ?? null;
  const etaRaw = info.time_metrics?.estimated_delivery_date;
  const eta = typeof etaRaw?.to === "string" ? etaRaw.to.slice(0, 10) : typeof etaRaw?.from === "string" ? etaRaw.from.slice(0, 10) : null;
  const evTime = typeof ev?.time_iso === "string" ? Date.parse(ev.time_iso) : NaN;
  return {
    status,
    lastEvent: typeof ev?.description === "string" ? ev.description.slice(0, 300) : null,
    lastLocation: typeof ev?.location === "string" && ev.location ? ev.location.slice(0, 120) : null,
    eta,
    deliveredAt: status === "delivered" && Number.isFinite(evTime) ? evTime : null,
  };
}

/**
 * Backoff (#41). Every attempt moves `checked_at`. A failed attempt (17TRACK rejected the number, or
 * gave no usable answer) adds one to `track_failures` and sets `track_retry_at`: 5 min after the
 * 1st failure, 1 h after the 2nd, 1 day after the 3rd and later. At MAX_TRACKING_FAILURES the cron
 * stops polling it; Refresh tracking (refreshShipments on that one row) or editing the number or
 * carrier tries again, and any success resets the count.
 */
export const MAX_TRACKING_FAILURES = 5;
export const TRACKING_BACKOFF_MS = [5 * 60_000, 3_600_000, 86_400_000] as const;

/** One failed lookup of a shipment: count it, schedule the next try, keep the reason. A statement, so a run batches them. */
function failureStmt(env: Env, id: string, kind: "rejected" | "error", reason: string, now: number, lastEvent?: string): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE purchase_shipments SET checked_at = ?2, track_failures = track_failures + 1,
       track_retry_at = ?2 + CASE track_failures WHEN 0 THEN ?3 WHEN 1 THEN ?4 ELSE ?5 END,
       track_error = ?6, track_error_kind = ?7, last_event = COALESCE(?8, last_event) WHERE id = ?1`,
  ).bind(id, now, TRACKING_BACKOFF_MS[0], TRACKING_BACKOFF_MS[1], TRACKING_BACKOFF_MS[2], reason.slice(0, 200), kind, lastEvent ?? null);
}

/** Run a phase's row updates as one D1 batch (one subrequest, #36), in the order they were made. */
async function runAll(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  if (stmts.length) await env.DB.batch(stmts);
}

/** Register (if needed) and read the latest status of some shipments. Updates rows. */
export async function refreshShipments(env: Env, shipments: ShipmentRow[], now = Date.now()): Promise<number> {
  let ships = shipments;
  if (!trackingAuto(env) || !ships.length) return 0;
  const unregistered = ships.filter((s) => !s.registered);
  const failed = new Set<string>();
  if (unregistered.length) {
    // Each phase collects its row updates and runs them as one D1 batch (#36); same statements, same order.
    const writes: D1PreparedStatement[] = [];
    try {
      // Tell 17TRACK the carrier when we know it: it can't tell e.g. a 12-digit FedEx number on its own.
      const data = await call(env, "register", unregistered.map((s) => (carrierCode(s.carrier) ? { number: s.tracking_no, carrier: carrierCode(s.carrier) } : { number: s.tracking_no })));
      const ok = new Set<string>([...(data?.accepted ?? []).map((a: any) => a.number), ...(data?.rejected ?? []).filter((r: any) => r?.error?.code === ALREADY_REGISTERED).map((r: any) => r.number)]);
      for (const s of unregistered) if (ok.has(s.tracking_no)) writes.push(env.DB.prepare("UPDATE purchase_shipments SET registered = 1 WHERE id = ?1").bind(s.id));
      for (const r of data?.rejected ?? []) {
        if (r?.error?.code === ALREADY_REGISTERED) continue;
        const why = String(r?.error?.message ?? "rejected").slice(0, 200);
        for (const s of unregistered.filter((x) => x.tracking_no === r?.number && !failed.has(x.id))) {
          failed.add(s.id);
          console.warn(`purchases: 17TRACK rejected ${s.tracking_no} (${r?.error?.code}): ${why}`);
          // Show why on the dashboard, and back off instead of retrying every tick.
          writes.push(failureStmt(env, s.id, "rejected", why, now, `Automatic tracking couldn't start: ${why}${s.carrier ? "" : " Set the carrier and refresh."}`));
        }
      }
      await runAll(env, writes);
    } catch (e) {
      const why = (e as Error).message;
      console.warn("purchases: 17TRACK register failed", why);
      // Not registered, so asking for their status now would only fail too.
      // Nothing above was written (the batch is all or nothing), so each row fails exactly once.
      for (const s of unregistered) failed.add(s.id);
      await runAll(env, unregistered.map((s) => failureStmt(env, s.id, "error", why, now)));
    }
  }
  ships = ships.filter((s) => !failed.has(s.id));
  let updated = 0;
  for (let i = 0; i < ships.length; i += 40) {
    const batch = ships.slice(i, i + 40);
    let data: any;
    try {
      data = await call(env, "gettrackinfo", batch.map((s) => ({ number: s.tracking_no })));
    } catch (e) {
      const why = (e as Error).message;
      console.warn("purchases: 17TRACK gettrackinfo failed", why);
      await runAll(env, batch.map((s) => failureStmt(env, s.id, "error", why, now)));
      continue;
    }
    const writes: D1PreparedStatement[] = [];
    const answered = new Set<string>();
    // The same number can be on two orders: every row with it gets the answer.
    const rowsFor = (n: unknown) => batch.filter((x) => x.tracking_no === n && !answered.has(x.id));
    for (const a of data?.accepted ?? []) {
      const t = parseTrackInfo(a);
      for (const s of rowsFor(a?.number)) {
        answered.add(s.id);
        writes.push(
          env.DB.prepare(
            `UPDATE purchase_shipments SET status = ?2, status_source = '17track', last_event = ?3, last_location = ?4, eta = ?5,
             delivered_at = COALESCE(?6, delivered_at), registered = 1, checked_at = ?7,
             carrier = COALESCE(carrier, ?8), track_failures = 0, track_retry_at = NULL, track_error = NULL, track_error_kind = NULL
           WHERE id = ?1`,
          ).bind(s.id, t.status, t.lastEvent, t.lastLocation, t.eta, t.deliveredAt, now, carrierName(a.carrier)),
        );
        updated++;
      }
    }
    for (const r of data?.rejected ?? []) {
      const why = String(r?.error?.message ?? "rejected").slice(0, 200);
      for (const s of rowsFor(r?.number)) {
        answered.add(s.id);
        console.warn(`purchases: 17TRACK gettrackinfo rejected ${s.tracking_no} (${r?.error?.code}): ${why}`);
        writes.push(failureStmt(env, s.id, "rejected", why, now));
      }
    }
    // A number missing from 17TRACK's answer counts as a failed try too, so it can't jump the queue.
    for (const s of batch) if (!answered.has(s.id)) writes.push(failureStmt(env, s.id, "error", "17TRACK did not answer for this number", now));
    await runAll(env, writes);
  }
  return updated;
}

/** 17TRACK error code: the number is already registered (fine, keep going). */
const ALREADY_REGISTERED = -18019901;

/**
 * 17TRACK carrier codes (https://res.17track.net/asset/carrier/info/apicarrier.all.json).
 * Amazon is left to 17TRACK's own detection (its TBA numbers are unambiguous).
 */
const CARRIER_CODES: Record<string, number> = { ups: 100002, usps: 21051, fedex: 100003, dhl: 100001 };

export function carrierCode(carrier: string | null | undefined): number | undefined {
  return carrier ? CARRIER_CODES[carrier.toLowerCase()] : undefined;
}

/** Our carrier name for a 17TRACK carrier code. */
function carrierName(code: unknown): string | null {
  const m: Record<number, string> = { 100002: "ups", 21051: "usps", 100003: "fedex", 100001: "dhl", 100308: "amazon", 101392: "amazon" };
  return typeof code === "number" ? (m[code] ?? null) : null;
}

/**
 * Cron: poll undelivered shipments of open orders, each at most every 2 h, for up to 60 days.
 * Failing ones wait for their `track_retry_at` and stopped ones are left out, in SQL, so they
 * never take a place in the 40-row batch from healthy ones.
 */
export async function pollShipments(env: Env, now = Date.now()): Promise<number> {
  if (!trackingAuto(env)) return 0;
  const { results } = await env.DB.prepare(
    `SELECT s.* FROM purchase_shipments s JOIN purchase_orders o ON o.id = s.order_id
     WHERE o.status = 'ordered' AND s.status NOT IN ('delivered', 'expired') AND s.created_at > ?2
       AND s.track_failures < ?3
       AND (CASE WHEN s.track_retry_at IS NOT NULL THEN s.track_retry_at <= ?4 ELSE (s.checked_at IS NULL OR s.checked_at < ?1) END)
     ORDER BY s.checked_at LIMIT 40`,
  )
    .bind(now - POLL_EVERY_MS, now - STOP_AFTER_MS, MAX_TRACKING_FAILURES, now)
    .all<ShipmentRow>();
  return refreshShipments(env, results, now);
}
