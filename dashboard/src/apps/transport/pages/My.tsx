import { useId, useState, type FormEvent } from "react";
import type {
  DriverKind,
  Leg,
  MyRide,
  MySignupInput,
  MyTransport,
  MyTransportEvent,
  OfferInput,
  TransportMode,
  VehicleDto,
  VehicleLeg,
  VehicleOption,
} from "../../../../../src/apps/transport/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, useMe } from "../../../components";
import { fmtDateTime, fmtWhen } from "../../../format";
import { LEG_LABELS, LEGS, MODE_LABELS, PhoneLink, SlipBadge, fmtDeparture, fromLocalInput, legTime, plural } from "../shared";

type Save = (key: string, fn: () => Promise<MyTransport>, ok: string) => Promise<boolean>;

/** Student page: my ride to and from each upcoming event (mobile-first). */
export function MyTransportPage() {
  const { data, error, loading, reload, setData } = useApi<MyTransport>("/api/transport/my");
  const flash = useFlash();
  const [busy, setBusy] = useState<string | null>(null);

  const save: Save = async (key, fn, ok) => {
    setBusy(key);
    try {
      setData(await fn());
      flash.show("good", ok);
      return true;
    } catch (e) {
      flash.show("bad", errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const events = data?.events ?? [];
  return (
    <div className="tr-my">
      <PageHeader title="My rides" />
      {flash.node}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : events.length === 0 && !error ? (
        <div className="empty">No upcoming events need transport right now. When one does, it shows up here and the bot DMs you.</div>
      ) : (
        events.map((e) => <MyEventCard key={e.event.id} e={e} busy={busy} save={save} />)
      )}
    </div>
  );
}

function MyEventCard({ e, busy, save }: { e: MyTransportEvent; busy: string | null; save: Save }) {
  const ev = e.event;
  const cancelled = ev.status === "cancelled";
  const closed = e.closed || cancelled;
  const slipProblem = e.slip !== "verified" && e.slip !== "not_required";
  const liveCars = e.myCars.filter((c) => c.status !== "cancelled");
  return (
    <section className="card tr-my-event" aria-labelledby={`tr-my-${ev.id}`}>
      <h2 id={`tr-my-${ev.id}`}>{ev.title}</h2>
      <p className="muted small tr-my-when">
        {fmtWhen(ev.startAt, ev.endAt, ev.allDay)}
        {ev.location ? ` · ${ev.location}` : ""}
      </p>
      <p className="badges">
        {cancelled ? (
          <Badge tone="bad">Cancelled</Badge>
        ) : closed ? (
          <Badge tone="warn">Sign-ups closed</Badge>
        ) : (
          ev.deadlineAt && <Badge tone="info">Choose by {fmtDateTime(ev.deadlineAt)}</Badge>
        )}
        <SlipBadge slip={e.slip} />
      </p>
      {cancelled && <div className="alert alert-error">This event was cancelled.</div>}
      {!cancelled && closed && <div className="alert alert-warn">Sign-ups are closed. To change your ride now, talk to a mentor.</div>}
      {e.rsvp === "not_attending" && !cancelled && (
        <div className="alert alert-warn">You said you're not going. If that changed, answer “I will attend” on the Slack post first.</div>
      )}
      {slipProblem && !cancelled && (
        <div className="alert alert-warn">
          <span>
            Your permission slip hasn't been approved yet.
            {e.slip === "missing" && " Upload it from the Slack DM about this event."}
            {e.slip === "rejected" && " It was rejected; upload a new one from the Slack DM."}
            {e.slip === "submitted" && " A mentor will check it soon."}
          </span>
        </div>
      )}

      <div className="tr-legs">
        {LEGS.map((leg) => (
          <LegCard key={leg} e={e} leg={leg} ride={e.rides[leg]} closed={closed} busy={busy} save={save} />
        ))}
      </div>

      {liveCars.length > 0 && (
        <div className="tr-mycars">
          <h3>{liveCars.length === 1 ? "The car I offered" : "Cars I offered"}</h3>
          {liveCars.map((c) => (
            <MyCar key={c.id} e={e} car={c} closed={closed} busy={busy} save={save} />
          ))}
        </div>
      )}
    </section>
  );
}

function LegCard(props: { e: MyTransportEvent; leg: Leg; ride: MyRide | undefined; closed: boolean; busy: string | null; save: Save }) {
  const { e, leg, ride, closed } = props;
  const me = useMe();
  const [changing, setChanging] = useState(false);
  const signup = ride?.signup ?? null;
  const v = ride?.vehicle ?? null;
  const time = v ? legTime(v, leg) : null;
  const others = v ? (v.riders[leg] ?? []).filter((r) => r.userId !== me.slackUserId) : [];
  return (
    <div className={`tr-leg${signup ? "" : " tr-leg-empty"}`}>
      <h3 className="tr-leg-title">{LEG_LABELS[leg]}</h3>
      {!signup ? (
        <p className="tr-leg-none">{closed ? "No ride chosen." : "You haven't picked yet."}</p>
      ) : (
        <div className="tr-ride">
          <p className="tr-ride-mode">
            <strong>{v ? v.label : MODE_LABELS[signup.mode]}</strong>
            {v && <span className="muted small"> · {MODE_LABELS[signup.mode]}</span>}
          </p>
          {!signup.approved && <p className="note small">Waiting for a mentor to approve</p>}
          {v?.status === "pending_approval" && <p className="note small">This car is waiting for a mentor to approve it</p>}
          {signup.note && <p className="small">“{signup.note}”</p>}
          {v && (
            <dl className="tr-vfacts">
              <div>
                <dt>Leaves</dt>
                <dd>{fmtDeparture(time)}</dd>
              </div>
              <div>
                <dt>From</dt>
                <dd>{(leg === "from" && v.kind === "bus" ? e.event.location : v.departLocation) ?? <span className="muted">Not set yet</span>}</dd>
              </div>
              {v.kind === "car" ? (
                <div>
                  <dt>Driver</dt>
                  <dd>
                    {v.driverName ?? "—"} <PhoneLink phone={v.driverPhone} />
                  </dd>
                </div>
              ) : (
                <div>
                  <dt>Chaperone</dt>
                  <dd>
                    {v.chaperones.length === 0 ? (
                      <span className="muted">Not assigned yet</span>
                    ) : (
                      v.chaperones.map((c) => (
                        <span key={c.email} className="block">
                          {c.name ?? c.email} <PhoneLink phone={c.phone} />
                        </span>
                      ))
                    )}
                  </dd>
                </div>
              )}
            </dl>
          )}
          {v?.notes && <p className="small muted">{v.notes}</p>}
          {others.length > 0 && <p className="small">With {others.map((o) => o.name).join(", ")}</p>}
        </div>
      )}
      {!closed && !changing && (
        <button type="button" className={`btn btn-small${signup ? "" : " btn-primary"}`} onClick={() => setChanging(true)}>
          {signup ? "Change" : `Choose how I'm getting ${leg === "to" ? "there" : "home"}`}
        </button>
      )}
      {!closed && changing && <ChangeForm {...props} onDone={() => setChanging(false)} />}
    </div>
  );
}

type Choice = TransportMode | "offer_parent" | "offer_student";

const CHOICE_LABELS: Record<Choice, string> = {
  team_bus: "Team bus",
  carpool: "Ride in someone's carpool",
  offer_parent: "My family can drive (offer our car)",
  drive_self: "I'm driving myself",
  student_driver: "I'm driving myself",
  offer_student: "I'm driving and can take others",
  parent_dropoff: "A parent is dropping me off / picking me up",
  other: "Something else",
};

function choicesFor(modes: TransportMode[]): Choice[] {
  const out: Choice[] = [];
  for (const m of modes) {
    if (m === "team_bus") out.push("team_bus");
    else if (m === "carpool") out.push("carpool", "offer_parent");
    else if (m === "student_driver") out.push("offer_student");
    else out.push(m);
  }
  return out;
}

function ChangeForm(props: { e: MyTransportEvent; leg: Leg; ride: MyRide | undefined; busy: string | null; save: Save; onDone: () => void }) {
  const { e, leg, ride, save } = props;
  const uid = useId();
  const current = ride?.signup ?? null;
  const choices = choicesFor(e.modes);
  const [choice, setChoice] = useState<Choice | "">(current && choices.includes(current.mode) ? current.mode : "");
  const [vehicleId, setVehicleId] = useState<number | null>(current?.vehicleId ?? null);
  const [note, setNote] = useState(current?.note ?? "");
  const options = ride?.options ?? [];
  const kindFor = choice === "team_bus" ? "bus" : choice === "carpool" ? "car" : null;
  const picks = kindFor ? options.filter((o) => o.kind === kindFor) : [];
  const key = `leg:${e.event.id}:${leg}`;

  if (choice === "offer_parent" || choice === "offer_student") {
    return (
      <div className="tr-change">
        <OfferForm e={e} leg={leg} driverKind={choice === "offer_parent" ? "parent" : "student"} busy={props.busy} save={save} onDone={props.onDone} onBack={() => setChoice("")} />
      </div>
    );
  }

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!choice) return;
    const body: MySignupInput = { mode: choice, vehicleId: kindFor ? vehicleId : null, note: note.trim() || null };
    const ok = await save(key, () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/${leg}`, { method: "PUT", body }), `Saved: ${CHOICE_LABELS[choice]}, ${LEG_LABELS[leg].toLowerCase()}.`);
    if (ok) props.onDone();
  };
  const needsVehicle = !!kindFor && picks.length > 0 && vehicleId === null;
  const noVehicles = !!kindFor && picks.length === 0;
  const needsNote = choice === "other" && !note.trim();

  return (
    <form className="tr-change" onSubmit={submit}>
      <fieldset>
        <legend>How are you {leg === "to" ? "getting there" : "getting home"}?</legend>
        <div className="tr-choices">
          {choices.map((c) => (
            <label key={c} className="tr-choice">
              <input
                type="radio"
                name={`${uid}-mode`}
                checked={choice === c}
                onChange={() => {
                  setChoice(c);
                  setVehicleId(c === current?.mode ? current?.vehicleId ?? null : null);
                }}
              />
              <span>{CHOICE_LABELS[c]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {kindFor && (
        <fieldset>
          <legend>{kindFor === "bus" ? "Which bus?" : "Which car?"}</legend>
          {noVehicles ? (
            <p className="muted small">
              {kindFor === "bus" ? "No team bus is set up for this yet. Check back later or pick something else." : "No carpools with free seats yet. Pick something else, or offer your family's car."}
            </p>
          ) : (
            <div className="tr-choices">
              {picks.map((o) => (
                <VehicleChoice key={o.id} o={o} leg={leg} name={`${uid}-veh`} checked={vehicleId === o.id} mine={current?.vehicleId === o.id} onPick={() => setVehicleId(o.id)} />
              ))}
            </div>
          )}
        </fieldset>
      )}
      {choice && choice !== "team_bus" && choice !== "carpool" && (
        <div className="field">
          <label htmlFor={`${uid}-note`}>{choice === "other" ? "Tell the mentors how" : "Note for the mentors (optional)"}</label>
          <input id={`${uid}-note`} type="text" value={note} onChange={(ev) => setNote(ev.target.value)} placeholder={choice === "other" ? "Staying with my grandparents near the venue" : ""} />
        </div>
      )}
      {choice === "drive_self" && <p className="hint">A mentor may need to approve this before it counts.</p>}
      <div className="btn-row">
        <button type="submit" className="btn btn-primary btn-small" disabled={!choice || needsVehicle || noVehicles || needsNote || props.busy === key}>
          {props.busy === key ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn btn-small" onClick={props.onDone} disabled={props.busy === key}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function VehicleChoice({ o, leg, name, checked, mine, onPick }: { o: VehicleOption; leg: Leg; name: string; checked: boolean; mine: boolean; onPick: () => void }) {
  const full = o.seatsLeft <= 0 && !mine;
  const t = legTime(o, leg);
  return (
    <label className={`tr-choice tr-choice-vehicle${full ? " tr-dim" : ""}`}>
      <input type="radio" name={name} checked={checked} disabled={full} onChange={onPick} />
      <span>
        <strong>{o.label}</strong> <span className="muted small">{full ? "Full" : mine ? "Your seat" : `${plural(o.seatsLeft, "seat")} left`}</span>
        <span className="small block">
          {t ? fmtDeparture(t) : "Time not set"}
          {o.departLocation ? ` · ${o.departLocation}` : ""}
          {o.driverName ? ` · driver ${o.driverName}` : ""}
        </span>
      </span>
    </label>
  );
}

function OfferForm(props: { e: MyTransportEvent; leg: Leg; driverKind: DriverKind; busy: string | null; save: Save; onDone: () => void; onBack: () => void }) {
  const { e, driverKind } = props;
  const uid = useId();
  const parent = driverKind === "parent";
  const [leg, setLeg] = useState<VehicleLeg>("both");
  const [driverName, setDriverName] = useState("");
  const [phone, setPhone] = useState("");
  const [capacity, setCapacity] = useState("3");
  const [departAt, setDepartAt] = useState("");
  const [returnAt, setReturnAt] = useState("");
  const [place, setPlace] = useState("");
  const [notes, setNotes] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const key = `offer:${e.event.id}`;

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const cap = Number(capacity);
    if (parent && !driverName.trim()) return setProblem("Enter the name of the parent who's driving.");
    if (!phone.trim()) return setProblem(parent ? "Enter the driver's phone number." : "Enter your phone number.");
    if (!Number.isInteger(cap) || cap < 0 || cap > 12) return setProblem("Seats must be a whole number from 0 to 12.");
    setProblem(null);
    const body: OfferInput = {
      leg,
      driverKind,
      driverName: parent ? driverName.trim() : null,
      driverPhone: phone.trim(),
      capacity: cap,
      departAt: leg === "from" ? null : fromLocalInput(departAt),
      returnAt: leg === "to" ? null : fromLocalInput(returnAt),
      departLocation: place.trim() || null,
      notes: notes.trim() || null,
    };
    const ok = await props.save(key, () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer`, { method: "POST", body }), "Thanks! A mentor will approve your car before others can join.");
    if (ok) props.onDone();
  };
  const f = (n: string) => `${uid}-${n}`;
  return (
    <form onSubmit={submit}>
      <h4 className="tr-offer-h">{parent ? "Offer your family's car" : "Offer to drive"}</h4>
      <p className="hint">A mentor approves the car before other students can pick it. The phone number is shown to riders and mentors{parent ? " and on the parent page" : ""}.</p>
      <div className="field">
        <label htmlFor={f("leg")}>Which way</label>
        <select id={f("leg")} value={leg} onChange={(ev) => setLeg(ev.target.value as VehicleLeg)}>
          <option value="both">Both ways</option>
          <option value="to">Getting there only</option>
          <option value="from">Getting home only</option>
        </select>
      </div>
      {parent && (
        <div className="field">
          <label htmlFor={f("dn")}>Parent driving</label>
          <input id={f("dn")} type="text" autoComplete="off" value={driverName} onChange={(ev) => setDriverName(ev.target.value)} placeholder="Jane Smith" required />
        </div>
      )}
      <div className="field">
        <label htmlFor={f("ph")}>{parent ? "Their phone" : "Your phone"}</label>
        <input id={f("ph")} type="tel" autoComplete={parent ? "off" : "tel"} value={phone} onChange={(ev) => setPhone(ev.target.value)} required />
      </div>
      <div className="field">
        <label htmlFor={f("cap")}>Seats for other students</label>
        <input id={f("cap")} type="number" inputMode="numeric" min={0} max={12} step={1} value={capacity} onChange={(ev) => setCapacity(ev.target.value)} required />
        <p className="hint">Don't count the driver{parent ? " or yourself" : ""}.</p>
      </div>
      {leg !== "from" && (
        <div className="field">
          <label htmlFor={f("dep")}>Leaving for the event at (optional)</label>
          <input id={f("dep")} type="datetime-local" value={departAt} onChange={(ev) => setDepartAt(ev.target.value)} />
        </div>
      )}
      {leg !== "to" && (
        <div className="field">
          <label htmlFor={f("ret")}>Leaving for home at (optional)</label>
          <input id={f("ret")} type="datetime-local" value={returnAt} onChange={(ev) => setReturnAt(ev.target.value)} />
        </div>
      )}
      <div className="field">
        <label htmlFor={f("pl")}>Pickup place (optional)</label>
        <input id={f("pl")} type="text" value={place} onChange={(ev) => setPlace(ev.target.value)} placeholder="Windham High School" />
      </div>
      <div className="field">
        <label htmlFor={f("no")}>Notes (optional)</label>
        <input id={f("no")} type="text" value={notes} onChange={(ev) => setNotes(ev.target.value)} placeholder="Silver minivan" />
      </div>
      {problem && (
        <p className="error-text" role="alert">
          {problem}
        </p>
      )}
      <div className="btn-row">
        <button type="submit" className="btn btn-primary btn-small" disabled={props.busy === key}>
          {props.busy === key ? "Sending…" : "Offer car"}
        </button>
        <button type="button" className="btn btn-small" onClick={props.onBack} disabled={props.busy === key}>
          Back
        </button>
      </div>
    </form>
  );
}

function MyCar({ e, car, closed, busy, save }: { e: MyTransportEvent; car: VehicleDto; closed: boolean; busy: string | null; save: Save }) {
  const key = `cancelcar:${car.id}`;
  const legs = LEGS.filter((l) => car.leg === l || car.leg === "both");
  const cancel = () => {
    const n = car.riders.to.length + car.riders.from.length;
    if (!confirm(`Cancel ${car.label}?${n ? ` Its riders will be told and need to pick another ride.` : ""}`)) return;
    void save(key, () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer/${car.id}`, { method: "DELETE" }), "Car cancelled.");
  };
  return (
    <div className="tr-leg">
      <p className="tr-ride-mode">
        <strong>{car.label}</strong> <span className="muted small">· {car.driverName ?? "You"}</span>
      </p>
      {car.status === "pending_approval" && <p className="note small">Waiting for a mentor to approve</p>}
      {legs.map((l) => {
        const riders = car.riders[l] ?? [];
        return (
          <p key={l} className="small">
            <span className="muted">{LEG_LABELS[l]}:</span> {riders.length ? riders.map((r) => r.name).join(", ") : "no riders yet"} · {plural(car.seatsLeft[l], "seat")} left
          </p>
        );
      })}
      {!closed && (
        <button type="button" className="btn btn-small btn-danger-outline" disabled={busy === key} onClick={cancel}>
          {busy === key ? "Cancelling…" : "Cancel this car"}
        </button>
      )}
    </div>
  );
}
