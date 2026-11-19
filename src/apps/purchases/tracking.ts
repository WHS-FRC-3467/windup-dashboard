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

/** Register (if needed) and read the latest status of some shipments. Updates rows. */
export async function refreshShipments(env: Env, ships: ShipmentRow[], now = Date.now()): Promise<number> {
  if (!trackingAuto(env) || !ships.length) return 0;
  const unregistered = ships.filter((s) => !s.registered);
  if (unregistered.length) {
    try {
      const data = await call(env, "register", unregistered.map((s) => ({ number: s.tracking_no })));
      const ok = new Set<string>([...(data?.accepted ?? []).map((a: any) => a.number), ...(data?.rejected ?? []).filter((r: any) => r?.error?.code === -18019901).map((r: any) => r.number)]);
      for (const s of unregistered) if (ok.has(s.tracking_no)) await env.DB.prepare("UPDATE purchase_shipments SET registered = 1 WHERE id = ?1").bind(s.id).run();
    } catch (e) {
      console.warn("purchases: 17TRACK register failed", (e as Error).message);
    }
  }
  let updated = 0;
  for (let i = 0; i < ships.length; i += 40) {
    const batch = ships.slice(i, i + 40);
    let data: any;
    try {
      data = await call(env, "gettrackinfo", batch.map((s) => ({ number: s.tracking_no })));
    } catch (e) {
      console.warn("purchases: 17TRACK gettrackinfo failed", (e as Error).message);
      continue;
    }
    for (const a of data?.accepted ?? []) {
      const s = batch.find((x) => x.tracking_no === a.number);
      if (!s) continue;
      const t = parseTrackInfo(a);
      await env.DB.prepare(
        `UPDATE purchase_shipments SET status = ?2, status_source = '17track', last_event = ?3, last_location = ?4, eta = ?5,
           delivered_at = COALESCE(?6, delivered_at), registered = 1, checked_at = ?7,
           carrier = COALESCE(carrier, ?8) WHERE id = ?1`,
      )
        .bind(s.id, t.status, t.lastEvent, t.lastLocation, t.eta, t.deliveredAt, now, carrierName(a.carrier))
        .run();
      updated++;
    }
  }
  return updated;
}

/** 17TRACK numeric carrier codes for the big US carriers. */
function carrierName(code: unknown): string | null {
  const m: Record<number, string> = { 100002: "ups", 21051: "usps", 100003: "fedex", 100001: "dhl", 100143: "amazon" };
  return typeof code === "number" ? (m[code] ?? null) : null;
}

/** Cron: poll undelivered shipments of open orders, each at most every 2 h, for up to 60 days. */
export async function pollShipments(env: Env, now = Date.now()): Promise<number> {
  if (!trackingAuto(env)) return 0;
  const { results } = await env.DB.prepare(
    `SELECT s.* FROM purchase_shipments s JOIN purchase_orders o ON o.id = s.order_id
     WHERE o.status = 'ordered' AND s.status NOT IN ('delivered', 'expired')
       AND (s.checked_at IS NULL OR s.checked_at < ?1) AND s.created_at > ?2
     ORDER BY s.checked_at LIMIT 40`,
  )
    .bind(now - POLL_EVERY_MS, now - STOP_AFTER_MS)
    .all<ShipmentRow>();
  return refreshShipments(env, results, now);
}
