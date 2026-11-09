import { useId, useState, type FormEvent } from "react";
import type { DriverKind, VehicleDto, VehicleInput, VehicleKind, VehicleLeg } from "../../../../src/apps/transport/types";
import { fromLocalInput, toLocalInput } from "./shared";

/** Add or edit a bus or car (mentors). */
export function VehicleForm(props: {
  initial?: VehicleDto;
  pickupLocations: { id: string; name: string }[];
  busy: boolean;
  onSubmit: (v: VehicleInput) => void;
  onCancel: () => void;
}) {
  const v = props.initial;
  const uid = useId();
  const [kind, setKind] = useState<VehicleKind>(v?.kind ?? "bus");
  const [label, setLabel] = useState(v?.label ?? "");
  const [leg, setLeg] = useState<VehicleLeg>(v?.leg ?? "both");
  const [capacity, setCapacity] = useState(String(v?.capacity ?? (kind === "bus" ? 30 : 3)));
  const [departAt, setDepartAt] = useState(toLocalInput(v?.departAt));
  const [returnAt, setReturnAt] = useState(toLocalInput(v?.returnAt));
  const [place, setPlace] = useState(v?.departLocation ?? props.pickupLocations[0]?.name ?? "");
  const [notes, setNotes] = useState(v?.notes ?? "");
  const [driverKind, setDriverKind] = useState<DriverKind>(v?.driverKind ?? "parent");
  const [driverName, setDriverName] = useState(v?.driverName ?? "");
  const [driverPhone, setDriverPhone] = useState(v?.driverPhone ?? "");
  const [problem, setProblem] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const cap = Number(capacity);
    if (!label.trim()) return setProblem("Give it a name, e.g. “Bus 1” or “Smith family car”.");
    if (!Number.isInteger(cap) || cap < 1) return setProblem("Seats must be a whole number of at least 1.");
    if (kind === "car" && !driverPhone.trim()) return setProblem("Cars need the driver's phone number.");
    setProblem(null);
    props.onSubmit({
      kind,
      label: label.trim(),
      leg,
      capacity: cap,
      departAt: leg === "from" ? null : fromLocalInput(departAt),
      returnAt: leg === "to" ? null : fromLocalInput(returnAt),
      departLocation: place.trim() || null,
      notes: notes.trim() || null,
      driverKind: kind === "car" ? driverKind : null,
      driverName: kind === "car" ? driverName.trim() || null : null,
      driverPhone: kind === "car" ? driverPhone.trim() || null : null,
    });
  };

  const f = (n: string) => `${uid}-${n}`;
  return (
    <form className="tr-form" onSubmit={submit}>
      <div className="grid-2">
        <div className="field">
          <label htmlFor={f("kind")}>Kind</label>
          <select id={f("kind")} value={kind} onChange={(e) => setKind(e.target.value as VehicleKind)} disabled={!!v}>
            <option value="bus">Bus</option>
            <option value="car">Car</option>
            {kind === "shuttle" && <option value="shuttle">Daily shuttle</option>}
          </select>
        </div>
        <div className="field">
          <label htmlFor={f("label")}>Name</label>
          <input id={f("label")} type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={kind === "bus" ? "Bus 2" : "Smith family car"} required />
        </div>
        <div className="field">
          <label htmlFor={f("leg")}>Runs</label>
          <select id={f("leg")} value={leg} onChange={(e) => setLeg(e.target.value as VehicleLeg)}>
            <option value="both">Both ways</option>
            <option value="to">Getting there only</option>
            <option value="from">Getting home only</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor={f("cap")}>Seats for students</label>
          <input id={f("cap")} type="number" inputMode="numeric" min={1} max={200} step={1} value={capacity} onChange={(e) => setCapacity(e.target.value)} required />
        </div>
        {leg !== "from" && (
          <div className="field">
            <label htmlFor={f("dep")}>Leaves for the event at</label>
            <input id={f("dep")} type="datetime-local" value={departAt} onChange={(e) => setDepartAt(e.target.value)} />
          </div>
        )}
        {leg !== "to" && (
          <div className="field">
            <label htmlFor={f("ret")}>Leaves for home at</label>
            <input id={f("ret")} type="datetime-local" value={returnAt} onChange={(e) => setReturnAt(e.target.value)} />
          </div>
        )}
        <div className="field">
          <label htmlFor={f("place")}>Pickup place</label>
          <input id={f("place")} type="text" list={f("places")} value={place} onChange={(e) => setPlace(e.target.value)} />
          <datalist id={f("places")}>
            {props.pickupLocations.map((p) => (
              <option key={p.id} value={p.name} />
            ))}
          </datalist>
        </div>
        <div className="field">
          <label htmlFor={f("notes")}>Notes</label>
          <input id={f("notes")} type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
        </div>
      </div>
      {kind === "car" && (
        <fieldset>
          <legend>Driver</legend>
          <div className="grid-3">
            <div className="field">
              <label htmlFor={f("dk")}>Who drives</label>
              <select id={f("dk")} value={driverKind} onChange={(e) => setDriverKind(e.target.value as DriverKind)}>
                <option value="parent">A parent / adult</option>
                <option value="student">A student</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor={f("dn")}>Driver's name</label>
              <input id={f("dn")} type="text" autoComplete="off" value={driverName} onChange={(e) => setDriverName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor={f("dp")}>Driver's phone</label>
              <input id={f("dp")} type="tel" autoComplete="off" value={driverPhone} onChange={(e) => setDriverPhone(e.target.value)} required />
            </div>
          </div>
        </fieldset>
      )}
      {problem && (
        <p className="error-text" role="alert">
          {problem}
        </p>
      )}
      <div className="btn-row">
        <button type="submit" className="btn btn-primary btn-small" disabled={props.busy}>
          {props.busy ? "Saving…" : v ? "Save changes" : `Add ${kind}`}
        </button>
        <button type="button" className="btn btn-small" onClick={props.onCancel} disabled={props.busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
