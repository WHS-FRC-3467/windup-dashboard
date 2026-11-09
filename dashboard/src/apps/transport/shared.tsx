/** Small pieces shared by the Windup Transport pages. */
import type { Leg, SlipState, TransportMode, VehicleDto } from "../../../../src/apps/transport/types";
import { MODE_LABELS } from "../../../../src/apps/transport/types";
import { Badge, type Tone } from "../../components";
import { fmtDate, fmtTime, timezone } from "../../format";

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
};

export function SlipBadge({ slip }: { slip: SlipState }) {
  const s = SLIP[slip] ?? SLIP.missing;
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

/** Tap-to-call link. The number only ever goes in a tel: URL. */
export function PhoneLink({ phone }: { phone: string | null | undefined }) {
  if (!phone) return null;
  const digits = phone.replace(/[^\d+]/g, "");
  if (!digits) return <span>{phone}</span>;
  return (
    <a className="tr-phone" href={`tel:${digits}`}>
      {phone}
    </a>
  );
}

/** Departure time for a vehicle on a leg ("to" uses departAt, "from" uses returnAt). */
export const legTime = (v: { departAt: number | null; returnAt: number | null }, leg: Leg) => (leg === "to" ? v.departAt : v.returnAt);

export function fmtDeparture(ms: number | null): string {
  return ms ? `${fmtDate(ms)} · ${fmtTime(ms)}` : "Time not set";
}

/** The vehicles that run on a leg. */
export const onLeg = (v: VehicleDto, leg: Leg) => v.leg === leg || v.leg === "both";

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

/** Copy text to the clipboard; resolves false when the browser refuses. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
