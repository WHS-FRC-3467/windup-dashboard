/**
 * The transport manifest of one event, shared by GET /events/:id/manifest.csv and the printable
 * GET /events/:id/manifest.html: one section per vehicle and leg (daily shuttles per day), then the
 * answers not tied to a vehicle.
 */
import type { AppConfig } from "../../config/schema";
import type { Cell } from "../../api/csv";
import { esc as h } from "../../checkin/html";
import { formatShort, formatWhen } from "../../lib/time";
import { MODE_LABELS, type BoardingLeg, type Leg, type SlipState, type VehicleKind } from "./types";
import { legCovers, LEGS } from "./db";
import { person, seatedOn, type EventData } from "./board";

export interface ManifestRider {
  name: string;
  slip: SlipState;
}

export interface ManifestSection {
  vehicleId: number;
  /** The vehicle label, with " (pending approval)" for a car waiting for approval. */
  vehicle: string;
  kind: VehicleKind;
  leg: BoardingLeg;
  departs: string;
  place: string | null;
  /** Bus: chaperones' names ("; "-joined); car: the driver. */
  who: string;
  phone: string;
  riders: ManifestRider[];
}

export interface ManifestOther {
  mode: string;
  leg: Leg;
  name: string;
  slip: SlipState;
  note: string;
}

export interface Manifest {
  sections: ManifestSection[];
  other: ManifestOther[];
}

export function manifestOf(cfg: AppConfig, d: EventData): Manifest {
  const tz = cfg.timezone;
  const sections: ManifestSection[] = [];
  for (const v of d.vehicles.filter((x) => x.status !== "cancelled" && x.kind !== "shuttle")) {
    const ch = d.chaperones.filter((x) => x.vehicle_id === v.id);
    const who =
      v.kind === "bus"
        ? ch.map((x) => x.name ?? d.profiles.get(x.person.toLowerCase())?.name ?? x.person).join("; ")
        : (v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : ""));
    const phone = v.kind === "bus" ? ch.map((x) => x.phone ?? d.profiles.get(x.person.toLowerCase())?.phone ?? "").filter(Boolean).join("; ") : (v.driver_phone ?? "");
    for (const leg of LEGS) {
      if (!legCovers(v.leg, leg)) continue;
      const at = leg === "to" ? v.depart_at : v.return_at;
      sections.push({
        vehicleId: v.id,
        vehicle: `${v.label}${v.status === "pending_approval" ? " (pending approval)" : ""}`,
        kind: v.kind,
        leg,
        departs: at ? formatShort(tz, at) : "",
        place: leg === "to" ? v.depart_location : null,
        who,
        phone,
        riders: seatedOn(d.signups, v.id, leg)
          .filter((x) => x.user_id !== v.driver_user_id)
          .map((sgn) => {
            const p = person(d, sgn.user_id);
            return { name: p.name, slip: p.slip };
          }),
      });
    }
  }
  // Daily shuttles, by day (leg "day").
  const shuttles = d.vehicles
    .filter((x) => x.status !== "cancelled" && x.kind === "shuttle")
    .sort((a, b) => (a.service_date ?? "").localeCompare(b.service_date ?? "") || a.id - b.id);
  for (const v of shuttles) {
    sections.push({
      vehicleId: v.id,
      vehicle: v.label,
      kind: v.kind,
      leg: "day",
      departs: v.depart_at ? formatShort(tz, v.depart_at) : "",
      place: v.depart_location,
      who: "",
      phone: "",
      riders: d.shuttleRiders
        .filter((x) => x.vehicle_id === v.id)
        .map((r) => {
          const p = person(d, r.user_id);
          return { name: p.name, slip: p.slip };
        }),
    });
  }
  const other = d.signups
    .filter((x) => x.vehicle_id === null)
    .map((sgn) => {
      const p = person(d, sgn.user_id);
      return { mode: MODE_LABELS[sgn.mode], leg: sgn.leg, name: p.name, slip: p.slip, note: sgn.note ?? "" };
    });
  return { sections, other };
}

export const MANIFEST_CSV_HEADER = ["vehicle", "leg", "departs", "rider", "slip", "driver/chaperone", "phone"];

export function manifestCsvRows(m: Manifest): Cell[][] {
  const rows: Cell[][] = [];
  for (const s of m.sections) for (const r of s.riders) rows.push([s.vehicle, s.leg, s.departs, r.name, r.slip, s.who, s.phone]);
  for (const o of m.other) rows.push([o.mode, o.leg, "", o.name, o.slip, o.note, ""]);
  return rows;
}

const SLIP_TEXT: Record<SlipState, string> = {
  verified: "Verified",
  submitted: "Submitted, not verified",
  missing: "Missing",
  rejected: "Rejected",
  not_required: "Not needed",
  hidden: "",
};

const LEG_TEXT: Record<BoardingLeg, string> = { to: "Getting there", from: "Getting home", day: "Shuttle day" };

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#000}
body{font-family:system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;font-size:12pt;line-height:1.35;padding:16px}
h1{font-size:18pt;margin:0 0 4px}
h2{font-size:15pt;margin:0 0 6px;border-bottom:2px solid #000;padding-bottom:2px}
h3{font-size:12pt;margin:12px 0 4px}
.meta{margin:0 0 4px}
.muted{color:#333}
table{width:100%;border-collapse:collapse;margin:4px 0 8px}
th,td{border:1px solid #000;padding:4px 6px;text-align:left;vertical-align:top}
th{background:#eee}
td.n{width:2.5em;text-align:right}
td.box{width:5em}
.vehicle{margin:0 0 24px}
.signoff{margin:14px 0 0;display:flex;gap:24px;flex-wrap:wrap}
.signoff span{flex:1 1 14em;border-top:1px solid #000;padding-top:2px;margin-top:28px;font-size:10pt}
.hint{font-size:10pt;color:#333;margin:0 0 16px}
@media print{
  body{padding:0}
  .hint{display:none}
  .vehicle{break-inside:auto}
  .vehicle + .vehicle, .other{break-before:page;page-break-before:always}
  tr{break-inside:avoid}
}
`;

/** The manifest as a self-contained printable page (no scripts, no external assets). Everything is escaped. */
export function manifestHtml(cfg: AppConfig, d: EventData, m: Manifest, now = Date.now()): string {
  const { ev } = d;
  const when = formatWhen(cfg.timezone, ev.start_at, ev.end_at, !!ev.all_day);
  // One section per vehicle, holding its legs (or its shuttle day).
  const byVehicle = new Map<number, ManifestSection[]>();
  for (const s of m.sections) byVehicle.set(s.vehicleId, [...(byVehicle.get(s.vehicleId) ?? []), s]);
  const vehicles = [...byVehicle.values()].map((legs) => {
    const first = legs[0];
    const role = first.kind === "bus" ? "Chaperone" : first.kind === "car" ? "Driver" : "";
    const legHtml = legs
      .map((s) => {
        const facts = [s.departs ? `leaves ${h(s.departs)}` : "", s.place ? `from ${h(s.place)}` : ""].filter(Boolean).join(", ");
        const rows = s.riders.length
          ? s.riders.map((r, i) => `<tr><td class="n">${i + 1}</td><td>${h(r.name)}</td><td>${h(SLIP_TEXT[r.slip] ?? r.slip)}</td><td class="box"></td></tr>`).join("")
          : `<tr><td colspan="4" class="muted">No riders</td></tr>`;
        return `<h3>${h(LEG_TEXT[s.leg])}${facts ? ` <span class="muted">(${facts})</span>` : ""}</h3>
<table><thead><tr><th>#</th><th>Rider</th><th>Permission slip</th><th>On board</th></tr></thead><tbody>${rows}</tbody></table>
<p class="meta">${s.riders.length} rider${s.riders.length === 1 ? "" : "s"}</p>`;
      })
      .join("\n");
    const people = role ? `<p class="meta"><strong>${role}${first.kind === "bus" && first.who.includes(";") ? "s" : ""}:</strong> ${h(first.who || "none yet")}${first.phone ? ` · ${h(first.phone)}` : ""}</p>` : "";
    return `<section class="vehicle">
<h2>${h(first.vehicle)}</h2>
${people}
${legHtml}
<div class="signoff"><span>Checked by (name)</span><span>Signature</span><span>Date and time</span></div>
</section>`;
  });
  const other = m.other.length
    ? `<section class="other">
<h2>Other answers</h2>
<table><thead><tr><th>Way</th><th>Leg</th><th>Student</th><th>Permission slip</th><th>Note</th></tr></thead><tbody>
${m.other.map((o) => `<tr><td>${h(o.mode)}</td><td>${h(LEG_TEXT[o.leg])}</td><td>${h(o.name)}</td><td>${h(SLIP_TEXT[o.slip] ?? o.slip)}</td><td>${h(o.note)}</td></tr>`).join("\n")}
</tbody></table>
</section>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Transport manifest: ${h(ev.title)}</title>
<style>${CSS}</style>
</head>
<body>
<header>
<h1>Transport manifest: ${h(ev.title)}</h1>
<p class="meta">${h(when)}${ev.location ? ` · ${h(ev.location)}` : ""}${ev.status === "cancelled" ? " · <strong>CANCELLED</strong>" : ""}</p>
<p class="meta muted">Printed ${h(formatShort(cfg.timezone, now))}</p>
<p class="hint">Use your browser's Print command. Each vehicle starts on a new page.</p>
</header>
${vehicles.join("\n") || "<p>No vehicles yet.</p>"}
${other}
</body>
</html>`;
}
