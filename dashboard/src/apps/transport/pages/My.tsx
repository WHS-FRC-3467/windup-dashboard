import { useId, useState, type FormEvent } from "react";
import type {
  DriverKind,
  Leg,
  MyRide,
  MySignupInput,
  MyTransport,
  MyTransportEvent,
  OfferInput,
  OfferPatch,
  TransportMode,
  MyCarDto,
  VehicleDto,
  VehicleLeg,
  VehicleOption,
} from "../../../../../src/apps/transport/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, useMe } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen } from "../../../format";
import { LEG_LABELS, LEGS, MODE_LABELS, MapLink, PhoneLink, Place, SlipBadge, StickyFlash, fmtDeparture, fromLocalInput, legTime, plural, toLocalInput } from "../shared";
import { fmtServiceDate, legPlace, offerNeedsApproval, parseMiles, seatFloor, seatProblem, waitlistCount } from "../logic";

/** Runs a change; `ok` is the success message, or a function of the new data that words it. */
type Save = (key: string, fn: () => Promise<MyTransport>, ok: string | ((d: MyTransport) => string)) => Promise<boolean>;

/** Student page: my ride to and from each upcoming event (mobile-first). */
export function MyTransportPage() {
  const { data, error, loading, reload, setData } = useApi<MyTransport>("/api/transport/my");
  const flash = useFlash();
  const [busy, setBusy] = useState<string | null>(null);

  const save: Save = async (key, fn, ok) => {
    setBusy(key);
    try {
      const d = await fn();
      setData(d);
      flash.show("good", typeof ok === "string" ? ok : ok(d));
      return true;
    } catch (e) {
      flash.show("bad", errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const events = data?.events ?? [];
  const pickups = data?.pickupLocations ?? [];
  return (
    <div className="tr-my">
      <PageHeader title="My rides" />
      <StickyFlash>{flash.node}</StickyFlash>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {data && pickups.length > 0 && <PickupPref pickups={pickups} current={data.myPickup ?? null} busy={busy} save={save} />}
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
        {ev.location && (
          <>
            {" · "}
            <Place name={ev.location} mapUrl={ev.venueMapUrl} />
          </>
        )}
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

      {(e.shuttles?.length ?? 0) > 0 && <MyShuttles e={e} closed={closed} busy={busy} save={save} />}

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
  const from = v ? legPlace(v, leg, e.event) : null;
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
          {signup.waitlisted && (
            <p className="note small tr-waitlisted">
              Waiting list{signup.waitlistPosition ? ` #${signup.waitlistPosition}` : ""} for {v?.label ?? "this ride"}. When a seat frees up you're moved in
              automatically.
            </p>
          )}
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
                <dd>
                  <Place name={from?.name} mapUrl={from?.mapUrl} empty={from?.venue ? "The event" : "Not set yet"} />
                </dd>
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
        <div className="btn-row tr-leg-actions">
          <button type="button" className={`btn btn-small${signup ? "" : " btn-primary"}`} onClick={() => setChanging(true)}>
            {signup ? "Change" : `Choose how I'm getting ${leg === "to" ? "there" : "home"}`}
          </button>
          {signup && <ClearAnswer {...props} />}
        </div>
      )}
      {!closed && changing && <ChangeForm {...props} onDone={() => setChanging(false)} />}
    </div>
  );
}

/** "Clear my answer" for one leg, with a confirm step. Frees the seat (the next waiter gets it). */
function ClearAnswer({ e, leg, ride, busy, save }: { e: MyTransportEvent; leg: Leg; ride: MyRide | undefined; busy: string | null; save: Save }) {
  const [asking, setAsking] = useState(false);
  const key = `clear:${e.event.id}:${leg}`;
  const where = leg === "to" ? "getting there" : "getting home";
  const seat = ride?.vehicle && ride.signup && !ride.signup.waitlisted ? ` You'll give up your seat on ${ride.vehicle.label}.` : ride?.signup?.waitlisted ? " You'll leave the waiting list." : "";
  if (!asking) {
    return (
      <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => setAsking(true)}>
        Clear my answer
      </button>
    );
  }
  const clear = async () => {
    const ok = await save(
      key,
      async () => {
        await api<{ ok: true }>(`/api/transport/my/${encodeURIComponent(e.event.id)}/${leg}`, { method: "DELETE" });
        return api<MyTransport>("/api/transport/my");
      },
      `Cleared your answer for ${where}.`,
    );
    if (ok) setAsking(false);
  };
  return (
    <div className="tr-confirm" role="group" aria-label={`Clear your answer for ${where}`}>
      <p className="small">
        Clear your answer for {where}?{seat}
      </p>
      <div className="btn-row">
        <button type="button" className="btn btn-small btn-danger-outline" disabled={busy === key} onClick={clear}>
          {busy === key ? "Clearing…" : "Clear answer"}
        </button>
        <button type="button" className="btn btn-small" disabled={busy === key} onClick={() => setAsking(false)} autoFocus>
          Keep it
        </button>
      </div>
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

  const picked = kindFor ? picks.find((o) => o.id === vehicleId) ?? null : null;
  const seated = (id: number) => current?.vehicleId === id && !current.waitlisted;
  const joinWaitlist = !!picked && isFull(picked) && !seated(picked.id);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!choice) return;
    const body: MySignupInput = { mode: choice, vehicleId: kindFor ? vehicleId : null, note: note.trim() || null };
    if (joinWaitlist) body.waitlist = true;
    const ok = await save(
      key,
      () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/${leg}`, { method: "PUT", body }),
      joinWaitlist ? `You're on the waiting list for ${picked?.label}. You'll get the next free seat.` : `Saved: ${CHOICE_LABELS[choice]}, ${LEG_LABELS[leg].toLowerCase()}.`,
    );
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
                <VehicleChoice key={o.id} o={o} leg={leg} name={`${uid}-veh`} checked={vehicleId === o.id} mine={seated(o.id)} onPick={() => setVehicleId(o.id)} />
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
          {props.busy === key ? "Saving…" : joinWaitlist ? "Join the waiting list" : "Save"}
        </button>
        <button type="button" className="btn btn-small" onClick={props.onDone} disabled={props.busy === key}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** A vehicle option with no free seat (old servers only send seatsLeft). */
const isFull = (o: VehicleOption) => o.full ?? o.seatsLeft <= 0;

function VehicleChoice({ o, leg, name, checked, mine, onPick }: { o: VehicleOption; leg: Leg; name: string; checked: boolean; mine: boolean; onPick: () => void }) {
  const full = isFull(o) && !mine;
  const t = legTime(o, leg);
  return (
    <label className={`tr-choice tr-choice-vehicle${full ? " tr-choice-full" : ""}`}>
      <input type="radio" name={name} checked={checked} onChange={onPick} />
      <span>
        <strong>{o.label}</strong> {o.nearMe && <Badge tone="good">Near you</Badge>}{" "}
        <span className="muted small">{full ? "Full · join the waiting list" : mine ? "Your seat" : `${plural(o.seatsLeft, "seat")} left`}</span>
        <span className="small block">
          {t ? fmtDeparture(t) : "Time not set"}
          {o.departLocation ? ` · ${o.departLocation}` : ""}
          {o.driverName ? ` · driver ${o.driverName}` : ""}
        </span>
      </span>
      {o.departLocation && <MapLink url={o.departMapUrl} />}
    </label>
  );
}

/** Offer a car, or edit one I offered (`car`). */
function OfferForm(props: { e: MyTransportEvent; leg: Leg; driverKind: DriverKind; car?: MyCarDto; busy: string | null; save: Save; onDone: () => void; onBack: () => void }) {
  const { e, driverKind, car } = props;
  const uid = useId();
  const parent = driverKind === "parent";
  const [leg, setLeg] = useState<VehicleLeg>(car?.leg ?? "both");
  const [driverName, setDriverName] = useState(car?.driverName ?? "");
  const [phone, setPhone] = useState(car?.driverPhone ?? "");
  const [capacity, setCapacity] = useState(String(car?.capacity ?? 3));
  const [departAt, setDepartAt] = useState(toLocalInput(car?.departAt));
  const [returnAt, setReturnAt] = useState(toLocalInput(car?.returnAt));
  const [place, setPlace] = useState(car?.departLocation ?? "");
  const [notes, setNotes] = useState(car?.notes ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const key = car ? `editcar:${car.id}` : `offer:${e.event.id}`;
  // New offers: 1 to 12 seats (the server's rule). Edits: no fewer than the students already seated.
  const floor = seatFloor(car, leg);
  const needsApproval = offerNeedsApproval(e, driverKind);

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    const cap = Number(capacity);
    if (parent && !driverName.trim()) return setProblem("Enter the name of the parent who's driving.");
    if (!phone.trim()) return setProblem(parent ? "Enter the driver's phone number." : "Enter your phone number.");
    const seatsWrong = seatProblem(capacity, floor);
    if (seatsWrong) return setProblem(seatsWrong);
    setProblem(null);
    if (car) {
      const patch: OfferPatch = {
        leg,
        driverName: parent ? driverName.trim() : car.driverName,
        driverPhone: phone.trim(),
        capacity: cap,
        departAt: leg === "from" ? null : fromLocalInput(departAt),
        returnAt: leg === "to" ? null : fromLocalInput(returnAt),
        departLocation: place.trim() || null,
        notes: notes.trim() || null,
      };
      const ok = await props.save(
        key,
        () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer/${car.id}`, { method: "PATCH", body: patch }),
        (d) =>
          car.status === "open" && carStatus(d, e.event.id, car.id) === "pending_approval"
            ? "Saved. A mentor needs to approve the new driver before others can join."
            : "Saved your car.",
      );
      if (ok) props.onDone();
      return;
    }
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
    const before = new Set(e.myCars.map((c) => c.id));
    const ok = await props.save(
      key,
      () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer`, { method: "POST", body }),
      (d) => {
        const mine = d.events.find((x) => x.event.id === e.event.id)?.myCars ?? [];
        const added = mine.find((c) => !before.has(c.id));
        const pending = added ? added.status === "pending_approval" : needsApproval;
        return pending ? "Thanks! A mentor will approve your car before others can join." : "Thanks! Your car is open, so other students can pick it now.";
      },
    );
    if (ok) props.onDone();
  };
  const f = (n: string) => `${uid}-${n}`;
  const phoneShown = `The phone number is shown to riders and mentors${parent ? " and on the parent page" : ""}.`;
  return (
    <form onSubmit={submit}>
      <h4 className="tr-offer-h">{car ? `Edit ${car.label}` : parent ? "Offer your family's car" : "Offer to drive"}</h4>
      {car ? (
        <p className="hint">
          {needsApproval ? "Changing the driver's name or phone needs a mentor's approval again. " : ""}
          {floor.seated > 0 ? `Seats can't go below the number of students already riding (${floor.seated}).` : "Keep at least 1 seat."}
        </p>
      ) : (
        <p className="hint">
          {needsApproval ? "A mentor approves the car before other students can pick it." : "Other students can pick the car as soon as you offer it."} {phoneShown}
        </p>
      )}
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
        <input id={f("cap")} type="number" inputMode="numeric" min={floor.min} max={12} step={1} value={capacity} onChange={(ev) => setCapacity(ev.target.value)} required />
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
          {props.busy === key ? (car ? "Saving…" : "Sending…") : car ? "Save changes" : "Offer car"}
        </button>
        <button type="button" className="btn btn-small" onClick={props.onBack} disabled={props.busy === key}>
          {car ? "Cancel" : "Back"}
        </button>
      </div>
    </form>
  );
}

/** A car's status in fresh data (null when it's gone). */
const carStatus = (d: MyTransport, eventId: string, carId: number) => d.events.find((x) => x.event.id === eventId)?.myCars.find((c) => c.id === carId)?.status ?? null;

function MyCar({ e, car, closed, busy, save }: { e: MyTransportEvent; car: MyCarDto; closed: boolean; busy: string | null; save: Save }) {
  const [editing, setEditing] = useState(false);
  const key = `cancelcar:${car.id}`;
  const legs = LEGS.filter((l) => car.leg === l || car.leg === "both");
  const started = Date.now() >= e.event.startAt;
  const cancel = () => {
    const n = car.riders.to.length + car.riders.from.length;
    if (!confirm(`Cancel ${car.label}?${n ? ` Its riders will be told and need to pick another ride.` : ""}`)) return;
    void save(key, () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer/${car.id}`, { method: "DELETE" }), "Car cancelled.");
  };
  if (editing) {
    return (
      <div className="tr-leg">
        <OfferForm e={e} leg="to" driverKind={car.driverKind ?? "parent"} car={car} busy={busy} save={save} onDone={() => setEditing(false)} onBack={() => setEditing(false)} />
      </div>
    );
  }
  return (
    <div className="tr-leg">
      <p className="tr-ride-mode">
        <strong>{car.label}</strong> <span className="muted small">· {car.driverName ?? "You"}</span>
      </p>
      {car.status === "pending_approval" && <p className="note small">Waiting for a mentor to approve</p>}
      {legs.map((l) => {
        const riders = car.riders[l] ?? [];
        const waiting = waitlistCount(car, l);
        return (
          <p key={l} className="small">
            <span className="muted">{LEG_LABELS[l]}:</span> {riders.length ? riders.map((r) => r.name).join(", ") : "no riders yet"} · {plural(car.seatsLeft[l], "seat")} left
            {waiting > 0 && <> · {waiting} on the waiting list</>}
          </p>
        );
      })}
      {car.departLocation && (
        <p className="small">
          <span className="muted">Pickup:</span> <Place name={car.departLocation} mapUrl={car.departMapUrl} />
        </p>
      )}
      {started && <MyMiles e={e} car={car} busy={busy} save={save} />}
      {!closed && (
        <div className="btn-row">
          <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => setEditing(true)}>
            Edit
          </button>
          <button type="button" className="btn btn-small btn-danger-outline" disabled={busy === key} onClick={cancel}>
            {busy === key ? "Cancelling…" : "Cancel this car"}
          </button>
        </div>
      )}
    </div>
  );
}

/** After the event starts, the student who offered a car logs its round-trip miles. */
function MyMiles({ e, car, busy, save }: { e: MyTransportEvent; car: MyCarDto; busy: string | null; save: Save }) {
  const uid = useId();
  const [draft, setDraft] = useState(car.miles == null ? "" : String(car.miles));
  const [problem, setProblem] = useState<string | null>(null);
  const key = `miles:${car.id}`;
  const parsed = parseMiles(draft);
  const changed = !Number.isNaN(parsed) && parsed !== (car.miles ?? null);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (parsed !== null && Number.isNaN(parsed)) return setProblem("Enter miles as a number, e.g. 42.5.");
    setProblem(null);
    const body: OfferPatch = { miles: parsed };
    await save(key, () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/offer/${car.id}`, { method: "PATCH", body }), "Thanks! Miles saved.");
  };
  return (
    <form className="tr-miles" onSubmit={submit}>
      <label htmlFor={`${uid}-mi`} className="small">
        Miles driven (round trip), for the team's mileage log
      </label>
      <span className="input-row">
        <input id={`${uid}-mi`} type="number" inputMode="decimal" min={0} max={5000} step="0.1" value={draft} onChange={(ev) => setDraft(ev.target.value)} placeholder="e.g. 84" />
        <button type="submit" className="btn btn-small" disabled={busy === key || !changed}>
          {busy === key ? "Saving…" : "Save miles"}
        </button>
      </span>
      {problem && (
        <span className="error-text small block" role="alert">
          {problem}
        </span>
      )}
    </form>
  );
}

/** "My usual pickup spot": carpools leaving from it are listed first and marked "Near you". */
function PickupPref({ pickups, current, busy, save }: { pickups: { id: string; name: string; mapUrl: string | null }[]; current: string | null; busy: string | null; save: Save }) {
  const uid = useId();
  const key = "prefs";
  const chosen = pickups.find((p) => p.id === current) ?? null;
  const change = (id: string) => {
    const pickupLocationId = id || null;
    const name = pickups.find((p) => p.id === id)?.name;
    void save(key, () => api<MyTransport>("/api/transport/my/prefs", { method: "PUT", body: { pickupLocationId } }), name ? `Saved: you usually leave from ${name}.` : "Pickup spot cleared.");
  };
  return (
    <div className="card tr-pickup-pref">
      <div className="field">
        <label htmlFor={`${uid}-sel`}>My usual pickup spot</label>
        <span className="input-row">
          <select id={`${uid}-sel`} value={current ?? ""} disabled={busy === key} onChange={(ev) => change(ev.target.value)}>
            <option value="">Not set</option>
            {pickups.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {chosen && <MapLink url={chosen.mapUrl} />}
        </span>
        <p className="hint">Carpools leaving from here are listed first, marked “Near you”. Mentors see it to help match rides.</p>
      </div>
    </div>
  );
}

/** Day-by-day hotel ↔ venue shuttles for a multi-day event. */
function MyShuttles({ e, closed, busy, save }: { e: MyTransportEvent; closed: boolean; busy: string | null; save: Save }) {
  const rows = (e.shuttles ?? []).slice().sort((a, b) => a.date.localeCompare(b.date));
  const toggle = (vid: number, on: boolean, day: string) =>
    save(
      `shuttle:${vid}`,
      () => api<MyTransport>(`/api/transport/my/${encodeURIComponent(e.event.id)}/shuttles/${vid}`, { method: "PUT", body: { on } }),
      on ? `You're riding the shuttle on ${day}.` : `You're off the shuttle on ${day}.`,
    );
  return (
    <div className="tr-myshuttles">
      <h3>Daily shuttles</h3>
      <p className="muted small">Between the hotel and the venue, each day. Pick the days you'll ride.</p>
      <ul className="tr-shuttle-days">
        {rows.map(({ date, vehicle: v, signedUp, full }) => {
          const day = fmtServiceDate(date);
          const left = v.shuttleRiders ? Math.max(0, v.capacity - v.shuttleRiders.length) : Math.min(v.seatsLeft.to, v.seatsLeft.from);
          const cancelled = v.status === "cancelled";
          const k = `shuttle:${v.id}`;
          const saving = busy === k;
          return (
            <li key={v.id} className={`tr-shuttle-day${signedUp ? " tr-shuttle-on" : ""}`}>
              <span className="tr-shuttle-info">
                <strong>{day}</strong>
                <span className="small block">
                  {v.departAt ? `Leaves ${fmtTime(v.departAt)}` : "Time not set"}
                  {v.returnAt ? ` · back ${fmtTime(v.returnAt)}` : ""}
                </span>
                <span className="small block muted">
                  From <Place name={v.departLocation} mapUrl={v.departMapUrl} /> · {cancelled ? "Cancelled" : full && !signedUp ? "Full" : `${plural(left, "seat")} left`}
                </span>
              </span>
              <span className="segmented tr-shuttle-toggle" role="group" aria-label={`Shuttle on ${day}`}>
                <button type="button" aria-pressed={signedUp} disabled={closed || cancelled || signedUp || full || saving} onClick={() => toggle(v.id, true, day)}>
                  {full && !signedUp ? "Full" : saving && !signedUp ? "Saving…" : "Ride"}
                </button>
                <button type="button" aria-pressed={!signedUp} disabled={closed || cancelled || !signedUp || saving} onClick={() => toggle(v.id, false, day)}>
                  {saving && signedUp ? "Saving…" : "Not riding"}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
