/** Small pieces shared by the Windup Transport pages. */
import { useEffect, useState, type ReactNode } from "react";
import type { Leg, SlipState, TransportMode, VehicleDto } from "../../../../src/apps/transport/types";
import { MODE_LABELS } from "../../../../src/apps/transport/types";
import { Badge, type Tone } from "../../components";
import { fmtDate, fmtTime, timezone } from "../../format";
import { showSlip, telHref } from "./logic";

export { MODE_LABELS };
export const ALL_MODES = Object.keys(MODE_LABELS) as TransportMode[];
export const LEGS: Leg[] = ["to", "from"];
export const LEG_LABELS: Record<Leg, string> = { to: "Getting there", from: "Getting home" };

const SLIP: Record<SlipState, { tone: Tone; label: string }> = {
  missing: { tone: "bad", label: "Slip missing" },
  submitted: { tone: "warn", label: "Slip submitted" },
  verified: { tone: "good", label: "Slip verified" },
  rejected: { tone: "bad", label: "Slip rejected" },
  not_required: { tone: "neutral", label: "No slip needed" },
  hidden: { tone: "neutral", label: "" },
};

/** Slip status badge. Nothing for "hidden" (students never see other riders' slips). */
export function SlipBadge({ slip }: { slip: SlipState | null | undefined }) {
  if (!showSlip(slip)) return null;
  const s = SLIP[slip as SlipState] ?? SLIP.missing;
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** Tap-to-call link. The number only ever goes in a tel: URL. */
export function PhoneLink({ phone }: { phone: string | null | undefined }) {
  if (!phone) return null;
  const href = telHref(phone);
  if (!href) return <span>{phone}</span>;
  return (
    <a className="tr-phone" href={href}>
      {phone}
    </a>
  );
}

/** "Map ↗" link next to a place, opened in a new tab. */
export function MapLink({ url, label = "Map" }: { url: string | null | undefined; label?: string }) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return (
    <a className="tr-map" href={url} target="_blank" rel="noreferrer">
      {label}
      <span aria-hidden="true"> ↗</span>
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** A place name with its map link. */
export function Place({ name, mapUrl, empty = "Not set" }: { name: string | null | undefined; mapUrl?: string | null; empty?: string }) {
  if (!name) return <span className="muted">{empty}</span>;
  return (
    <>
      {name} <MapLink url={mapUrl} />
    </>
  );
}

/** Departure time for a vehicle on a leg ("to" uses departAt, "from" uses returnAt). */
export const legTime = (v: { departAt: number | null; returnAt: number | null }, leg: Leg) => (leg === "to" ? v.departAt : v.returnAt);

export function fmtDeparture(ms: number | null): string {
  return ms ? `${fmtDate(ms)} · ${fmtTime(ms)}` : "Time not set";
}

/** The buses and cars that run on a leg (daily shuttles are listed separately). */
export const onLeg = (v: VehicleDto, leg: Leg) => v.kind !== "shuttle" && (v.leg === leg || v.leg === "both");

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** ms → "YYYY-MM-DDTHH:mm" (for <input type=datetime-local>) in the team timezone. */
export function toLocalInput(ms: number | null | undefined): string {
  if (!ms) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** "YYYY-MM-DDTHH:mm" in the team timezone → ms (null for empty / invalid). */
export function fromLocalInput(s: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  const offsetAt = (ms: number) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone(),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(ms);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - ms;
  };
  let guess = wanted - offsetAt(wanted);
  guess = wanted - offsetAt(guess); // second pass settles DST edges
  return guess;
}

/**
 * Holds a page's flash message (useFlash().node) and keeps it stuck just under the top bar while
 * the page scrolls, so a save error shows where the person is (phones: they're often far down).
 */
export function StickyFlash({ children }: { children: ReactNode }) {
  const [top, setTop] = useState(0);
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>(".topbar");
    if (!bar) return;
    const measure = () => setTop(getComputedStyle(bar).position === "sticky" || getComputedStyle(bar).position === "fixed" ? bar.offsetHeight : 0);
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(bar);
    return () => ro?.disconnect();
  }, []);
  if (!children) return null;
  return (
    <div className="tr-flash" style={{ top }}>
      {children}
    </div>
  );
}

/** Copy text to the clipboard; resolves false when the browser refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
