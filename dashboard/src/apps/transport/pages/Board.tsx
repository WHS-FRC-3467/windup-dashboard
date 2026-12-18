import { useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import type {
  AssignInput,
  ChaperoneInput,
  Leg,
  MentorProfile,
  PersonRef,
  TransportBoard,
  TransportMode,
  VehicleDto,
  VehicleInput,
} from "../../../../../src/apps/transport/types";
import { api, errorMessage } from "../../../api";
import { Avatar, Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen, relative } from "../../../format";
import { EventSettingsPanel, ParentLinkPanel } from "../BoardAdmin";
import { TransportStatusBadges } from "./Events";
import { LEG_LABELS, LEGS, MODE_LABELS, MapLink, PhoneLink, Place, SlipBadge, StickyFlash, fmtDeparture, legTime, onLeg, plural } from "../shared";
import { boardedCount, fmtServiceDate, groupByPickup, isShuttle, kindLabel, legPlace, logActor, logSentence, parseMiles, sortShuttles, type TransportLogEntry } from "../logic";
import { VehicleForm } from "../VehicleForm";

export type Run = (key: string, fn: () => Promise<TransportBoard | { board: TransportBoard }>, ok: string) => Promise<boolean>;

/** Modes that put a student in a bucket rather than a vehicle (used by the "Move to" menu). */
const BUCKET_MODES: TransportMode[] = ["drive_self", "parent_dropoff", "other"];

/** Mentor board for one event: vehicles, riders, buckets and the admin tools. */
export function TransportBoardPage() {
  const { id = "" } = useParams();
  const base = `/api/transport/events/${encodeURIComponent(id)}`;
  const { data: board, error, loading, reload, setData } = useApi<TransportBoard>(base);
  const flash = useFlash();
  const [leg, setLeg] = useState<Leg>("to");
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const run: Run = async (key, fn, ok) => {
    setBusy(key);
    try {
      const r = await fn();
      setData("board" in r ? r.board : r);
      flash.show("good", ok);
      return true;
    } catch (e) {
      flash.show("bad", errorMessage(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (loading && !board) return <Loading />;
  if (error && !board) return <ErrorBox message={error} onRetry={reload} />;
  if (!board) return null;

  const ev = board.event;
  const can = board.canEdit;
  const live = board.vehicles.filter((v) => v.status !== "cancelled");
  const cancelledCount = board.vehicles.length - live.length;
  const onThisLeg = live.filter((v) => onLeg(v, leg));
  const pendingCars = live.filter((v) => v.status === "pending_approval");
  const unchaperoned = live.filter((v) => v.kind === "bus" && v.chaperones.length < v.chaperoneMin);
  const shuttles = sortShuttles(live.filter(isShuttle));
  const buckets = board.buckets[leg] ?? [];
  const noAnswer = board.noAnswer[leg] ?? [];
  const noAnswerGroups = groupByPickup(noAnswer, board.pickupLocations);

  const assign: Assign = (input, who) =>
    run(`assign:${input.userId}:${input.leg}`, () => api<TransportBoard>(`${base}/assign`, { method: "POST", body: input }), `Moved ${who}.`);
  const clear: Clear = (p, l) =>
    run(
      `clear:${p.userId}:${l}`,
      async () => {
        await api<{ ok: true }>(`${base}/signups/${encodeURIComponent(p.userId)}/${l}`, { method: "DELETE" });
        return api<TransportBoard>(base);
      },
      `Cleared ${p.name}'s answer for ${LEG_LABELS[l].toLowerCase()}.`,
    );

  return (
    <>
      <p className="breadcrumb">
        <Link to="/transport/events">← Transport</Link>
      </p>
      <PageHeader title={ev.title}>
        <a className="btn btn-small" href={`${base}/manifest.csv`} download>
          Download manifest (CSV)
        </a>
        <a className="btn btn-small" href={`${base}/manifest.html`} target="_blank" rel="noopener">
          Print manifest<span className="sr-only"> (opens in a new tab)</span>
        </a>
      </PageHeader>
      <dl className="facts">
        <div>
          <dt>When</dt>
          <dd>{fmtWhen(ev.startAt, ev.endAt, ev.allDay)}</dd>
        </div>
        {ev.location && (
          <div>
            <dt>Where</dt>
            <dd>
              <Place name={ev.location} mapUrl={ev.venueMapUrl} />
            </dd>
          </div>
        )}
        <div>
          <dt>Sign-ups</dt>
          <dd>
            <TransportStatusBadges e={ev} />
            {ev.deadlineAt && <span className="muted small block">Deadline {fmtDateTime(ev.deadlineAt)}</span>}
          </dd>
        </div>
        <div>
          <dt>Answers</dt>
          <dd>
            <span className="tr-answer-counts">
              <span>{ev.counts.answered} answered</span> · <span>{ev.counts.noAnswer} no answer</span> · <span>{plural(ev.counts.seatsLeft, "seat")} left</span>
            </span>
            {ev.counts.slipsMissing > 0 && <span className="block">{plural(ev.counts.slipsMissing, "slip")} missing</span>}
          </dd>
        </div>
      </dl>
      <StickyFlash>{flash.node}</StickyFlash>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {ev.status === "cancelled" && <div className="alert alert-error">This event was cancelled on the calendar. Riders and drivers have been told.</div>}
      {!ev.enabled && ev.status !== "cancelled" && (
        <div className="alert alert-warn">Transport is switched off for this event, so students can't sign up.{can ? " Turn it on in Event settings below." : ""}</div>
      )}
      {unchaperoned.length > 0 && (
        <div className="alert alert-error tr-alert" role="status">
          <span>
            <strong>{plural(unchaperoned.length, "bus", "buses")} without a chaperone:</strong> {unchaperoned.map((v) => v.label).join(", ")}
          </span>
        </div>
      )}

      {(pendingCars.length > 0 || board.pendingSignups.length > 0) && (
        <section className="card tr-pending" aria-labelledby="tr-pending-h">
          <h2 id="tr-pending-h">Waiting for approval</h2>
          <ul className="tr-people">
            {pendingCars.map((v) => (
              <li key={`v${v.id}`} className="tr-person-row">
                <span>
                  <strong>{v.label}</strong> <span className="muted small">({kindLabel(v).toLowerCase()}{v.kind === "car" && v.driverKind !== "student" ? ", parent driver" : ""}, {plural(v.capacity, "seat")})</span>
                  <span className="small block">
                    {v.driverName ?? "Driver"} <PhoneLink phone={v.driverPhone} />
                    {v.offeredBy && <> · offered by {v.offeredBy.name}</>}
                  </span>
                </span>
                {can && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={!!busy}
                    onClick={() => run(`approve:${v.id}`, () => api(`/api/transport/vehicles/${v.id}/approve`, { method: "POST" }), `Approved ${v.label}.`)}
                  >
                    {busy === `approve:${v.id}` ? "Approving…" : "Approve car"}
                  </button>
                )}
              </li>
            ))}
            {board.pendingSignups.map((p) => (
              <li key={`s${p.userId}${p.leg}`} className="tr-person-row">
                <span className="person">
                  <Avatar src={p.avatarUrl} name={p.name} />
                  <span>
                    {p.name}
                    <span className="muted small block">
                      {MODE_LABELS[p.mode]} · {LEG_LABELS[p.leg].toLowerCase()}
                    </span>
                  </span>
                </span>
                {can && (
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    disabled={!!busy}
                    onClick={() =>
                      run(`approve-s:${p.userId}:${p.leg}`, () => api(`${base}/approve-signup`, { method: "POST", body: { userId: p.userId, leg: p.leg } }), `Approved ${p.name}.`)
                    }
                  >
                    {busy === `approve-s:${p.userId}:${p.leg}` ? "Approving…" : "Approve"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="toolbar tr-toolbar">
        <div className="segmented" role="group" aria-label="Which leg">
          {LEGS.map((l) => (
            <button key={l} type="button" aria-pressed={leg === l} onClick={() => setLeg(l)}>
              {LEG_LABELS[l]}
            </button>
          ))}
        </div>
        {can && !adding && (
          <button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
            + Add bus or car
          </button>
        )}
      </div>

      {adding && (
        <section className="card" aria-label="Add a bus or car">
          <h2>Add a bus or car</h2>
          <VehicleForm
            pickupLocations={board.pickupLocations}
            busy={busy === "add"}
            onCancel={() => setAdding(false)}
            onSubmit={async (input) => {
              if (await run("add", () => api(`${base}/vehicles`, { method: "POST", body: input }), `Added ${input.label}.`)) setAdding(false);
            }}
          />
        </section>
      )}

      <div className="tr-layout" style={{ "--tr-cols": Math.max(1, onThisLeg.length, shuttles.length > 0 ? 2 : 0) } as CSSProperties}>
        <div className="tr-main">
          <div className="tr-board">
            {onThisLeg.length === 0 && <div className="empty tr-board-empty">No buses or cars {leg === "to" ? "going to the event" : "coming home"} yet.</div>}
            {onThisLeg.map((v) => (
              <VehicleCard key={v.id} v={v} leg={leg} board={board} vehicles={onThisLeg} busy={busy} run={run} assign={assign} clear={clear} />
            ))}
          </div>
          {shuttles.length > 0 && <ShuttleSection shuttles={shuttles} board={board} busy={busy} run={run} />}
          {cancelledCount > 0 && <p className="muted small">{plural(cancelledCount, "cancelled vehicle")} not shown.</p>}
        </div>
        <aside className="tr-buckets" aria-label="Everyone's answers for this leg">
          {buckets
            .filter((b) => b.people.length > 0)
            .map((b) => (
              <section key={b.mode} className="card tr-bucket" aria-labelledby={`tr-b-${b.mode}`}>
                <h3 id={`tr-b-${b.mode}`}>
                  {MODE_LABELS[b.mode]} <span className="muted small">{b.people.length}</span>
                </h3>
                <ul className="tr-people">
                  {b.people.map((p) => (
                    <li key={p.userId} className="tr-person-row">
                      <PersonCell p={p}>
                        {!p.approved && <Badge tone="warn">Needs approval</Badge>}
                        {p.note && <span className="muted small block">“{p.note}”</span>}
                      </PersonCell>
                      {can && <MoveMenu p={p} leg={leg} vehicles={onThisLeg} current={`m:${b.mode}`} onMove={assign} onClear={clear} busy={busy} />}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          <section className="card tr-bucket tr-noanswer" aria-labelledby="tr-noanswer-h">
            <h3 id="tr-noanswer-h">
              No answer yet <span className="muted small">{noAnswer.length}</span>
            </h3>
            {noAnswer.length === 0 ? (
              <p className="muted small">Everyone on the roster has answered for this leg.</p>
            ) : noAnswerGroups ? (
              noAnswerGroups.map((g) => (
                <div key={g.key} className="tr-pickup-group">
                  <h4 className="tr-pickup-h">
                    {g.label} <span className="muted small">{g.people.length}</span>{" "}
                    <MapLink url={board.pickupLocations.find((l) => l.id === g.key)?.mapUrl} />
                  </h4>
                  <ul className="tr-people">
                    {g.people.map((p) => (
                      <li key={p.userId} className="tr-person-row">
                        <PersonCell p={p} />
                        {can && <MoveMenu p={p} leg={leg} vehicles={onThisLeg} current="" onMove={assign} busy={busy} />}
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            ) : (
              <ul className="tr-people">
                {noAnswer.map((p) => (
                  <li key={p.userId} className="tr-person-row">
                    <PersonCell p={p} />
                    {can && <MoveMenu p={p} leg={leg} vehicles={onThisLeg} current="" onMove={assign} busy={busy} />}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>

      {can && (
        <>
          <EventSettingsPanel board={board} base={base} busy={busy} run={run} />
          <ParentLinkPanel board={board} base={base} busy={busy} run={run} flash={flash.show} />
        </>
      )}
      <ActivityLog base={base} board={board} />
    </>
  );
}

/** The server sends at most this many log entries per page. */
const LOG_PAGE = 100;

/** Collapsed "Activity" list: the transport log, newest first, loaded when opened. */
function ActivityLog({ base, board }: { base: string; board: TransportBoard }) {
  const [entries, setEntries] = useState<TransportLogEntry[] | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const labels = useMemo(() => new Map(board.vehicles.map((v) => [v.id, v.serviceDate ? `${v.label} (${fmtServiceDate(v.serviceDate)})` : v.label])), [board.vehicles]);
  const load = async (before?: number) => {
    setLoading(true);
    setError(null);
    try {
      const r = await api<{ entries: TransportLogEntry[] }>(`${base}/log${before ? `?before=${before}` : ""}`);
      setEntries((cur) => (before && cur ? [...cur, ...r.entries] : r.entries));
      setMore(r.entries.length >= LOG_PAGE);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <details
      className="card tr-activity"
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open && entries === null && !loading) void load();
      }}
    >
      <summary>
        <h2 className="tr-activity-h">Activity</h2>
      </summary>
      <p className="muted small">Who changed what for this event's transport, newest first.</p>
      {error && <ErrorBox message={`Couldn't load the activity: ${error}`} onRetry={() => void load(entries?.length ? entries[entries.length - 1].id : undefined)} />}
      {entries === null ? (
        loading && <Loading label="Loading activity…" />
      ) : entries.length === 0 ? (
        <p className="muted small">Nothing yet.</p>
      ) : (
        <ol className="tr-people tr-activity-list">
          {entries.map((en) => (
            <li key={en.id} className="tr-activity-row">
              <span>{logSentence(en, (id) => labels.get(id) ?? null)}</span>
              <span className="muted small block">
                <time dateTime={new Date(en.at).toISOString()} title={fmtDateTime(en.at)}>
                  {relative(en.at)}
                </time>
                {" · "}
                {logActor(en)}
              </span>
            </li>
          ))}
        </ol>
      )}
      {entries !== null && (
        <div className="btn-row tr-activity-more">
          {more && (
            <button type="button" className="btn btn-small" disabled={loading} onClick={() => void load(entries[entries.length - 1]?.id)}>
              {loading ? "Loading…" : "Show older"}
            </button>
          )}
          <button type="button" className="btn btn-small btn-ghost" disabled={loading} onClick={() => void load()}>
            Refresh
          </button>
        </div>
      )}
    </details>
  );
}

function PersonCell({ p, children }: { p: PersonRef; children?: ReactNode }) {
  return (
    <span className="person tr-person">
      <Avatar src={p.avatarUrl} name={p.name} />
      <span>
        <span className="tr-person-name">{p.name}</span> <SlipBadge slip={p.slip} />
        {children}
      </span>
    </span>
  );
}

type Assign = (a: AssignInput, who: string) => Promise<boolean>;
type Clear = (p: PersonRef, leg: Leg) => Promise<boolean>;

const CLEAR = "x:clear";

/**
 * "Move to…" menu for coordinators: another vehicle on this leg, a no-vehicle mode, or (for someone
 * who has answered) clearing their answer. Choosing only selects; the button next to it acts, so
 * arrowing through the closed select with the keyboard never moves (and DMs) anyone.
 */
function MoveMenu(props: { p: PersonRef; leg: Leg; vehicles: VehicleDto[]; current: string; onMove: Assign; onClear?: Clear; busy: string | null }) {
  const { p, leg } = props;
  const [choice, setChoice] = useState("");
  const key = `assign:${p.userId}:${leg}`;
  const working = props.busy === key || props.busy === `clear:${p.userId}:${leg}`;
  const where = leg === "to" ? "getting there" : "getting home";
  const commit = async () => {
    const value = choice;
    if (!value || value === props.current) return;
    let ok = false;
    if (value === CLEAR) {
      if (!props.onClear) return;
      if (!confirm(`Clear ${p.name}'s answer for ${where}? They'll need to choose again${props.current.startsWith("v:") ? ", and their seat goes to the next person waiting" : ""}.`)) return;
      ok = await props.onClear(p, leg);
    } else if (value.startsWith("v:")) {
      const v = props.vehicles.find((x) => x.id === Number(value.slice(2)));
      if (!v) return;
      ok = await props.onMove({ userId: p.userId, leg, mode: v.kind === "bus" ? "team_bus" : "carpool", vehicleId: v.id }, p.name);
    } else {
      const mode = value.slice(2) as TransportMode;
      let note: string | null = null;
      if (mode === "other") {
        const n = prompt(`How is ${p.name} ${where}?`, "");
        if (n === null) return;
        note = n.trim() || null;
      }
      ok = await props.onMove({ userId: p.userId, leg, mode, vehicleId: null, note }, p.name);
    }
    if (ok) setChoice("");
  };
  const clearing = choice === CLEAR;
  return (
    <span className="tr-move-row">
      <select
        className="tr-move"
        aria-label={`Move ${p.name} (${where})`}
        value={choice}
        disabled={!!props.busy}
        onChange={(e) => setChoice(e.target.value)}
      >
        <option value="">Move to…</option>
        {props.vehicles
          .filter((v) => v.status === "open")
          .map((v) => (
            <option key={v.id} value={`v:${v.id}`} disabled={props.current === `v:${v.id}` || v.seatsLeft[leg] <= 0}>
              {v.label} ({v.seatsLeft[leg] <= 0 ? "full" : `${v.seatsLeft[leg]} left`})
            </option>
          ))}
        {BUCKET_MODES.map((m) => (
          <option key={m} value={`m:${m}`} disabled={props.current === `m:${m}`}>
            {MODE_LABELS[m]}
          </option>
        ))}
        {props.onClear && props.current && <option value={CLEAR}>Remove from this ride (clear answer)</option>}
      </select>
      {choice && (
        <button
          type="button"
          className={`btn btn-xs tr-move-go${clearing ? " btn-danger-outline" : " btn-primary"}`}
          disabled={!!props.busy}
          onClick={() => void commit()}
          aria-label={clearing ? `Clear ${p.name}'s answer for ${where}` : `Move ${p.name}`}
        >
          {working ? (clearing ? "Clearing…" : "Moving…") : clearing ? "Clear answer" : "Move"}
        </button>
      )}
    </span>
  );
}

function VehicleCard(props: {
  v: VehicleDto;
  leg: Leg;
  board: TransportBoard;
  vehicles: VehicleDto[];
  busy: string | null;
  run: Run;
  assign: Assign;
  clear: Clear;
}) {
  const { v, leg, board, busy, run } = props;
  const can = board.canEdit;
  const vbase = `/api/transport/vehicles/${v.id}`;
  const [editing, setEditing] = useState(false);
  const [signUp, setSignUp] = useState<null | { phone: string; loading: boolean }>(null);
  const [assigning, setAssigning] = useState(false);
  const riders = v.riders[leg] ?? [];
  const seats = v.seatsLeft[leg];
  const time = legTime(v, leg);
  const mine = board.me.chaperoning.includes(v.id);
  const needsChaperone = v.kind === "bus" && v.chaperones.length < v.chaperoneMin;
  const roomForChaperone = v.kind === "bus" && v.chaperones.length < v.chaperoneMax;
  // On the way home every bus and car leaves from the venue.
  const from = legPlace(v, leg, board.event);
  const place = from.name;
  const mapUrl = from.mapUrl ?? (from.venue ? null : board.pickupLocations.find((p) => p.name === place)?.mapUrl ?? null);
  const waitlist = v.waitlist?.[leg] ?? [];
  const boarded = boardedCount(v, leg);
  const rollCallUrl = `/transport/events/${encodeURIComponent(board.event.id)}/rollcall/${v.id}?leg=${leg}`;

  const chaperoneMe = async (phone: string | null) =>
    run(`chap:${v.id}`, () => api(`${vbase}/chaperones`, { method: "POST", body: { phone } satisfies ChaperoneInput }), `You're chaperoning ${v.label}.`);

  const startSignUp = async () => {
    if (board.me.phone) {
      void chaperoneMe(board.me.phone);
      return;
    }
    setSignUp({ phone: "", loading: true });
    try {
      const prof = await api<MentorProfile>("/api/transport/profile");
      setSignUp({ phone: prof.phone ?? "", loading: false });
    } catch {
      setSignUp({ phone: "", loading: false });
    }
  };

  const submitSignUp = async (e: FormEvent) => {
    e.preventDefault();
    if (!signUp) return;
    const phone = signUp.phone.trim();
    if (!phone) return;
    try {
      await api<MentorProfile>("/api/transport/profile", { method: "PUT", body: { phone } });
    } catch {
      // The sign-up below still carries the phone; the profile is only a convenience.
    }
    if (await chaperoneMe(phone)) setSignUp(null);
  };

  const removeChaperone = (email: string, name: string, self: boolean) => {
    if (!confirm(self ? `Step down as chaperone of ${v.label}?` : `Remove ${name} as chaperone of ${v.label}?`)) return;
    void run(`unchap:${v.id}:${email}`, () => api(`${vbase}/chaperones/${encodeURIComponent(email)}`, { method: "DELETE" }), self ? `You stepped down from ${v.label}.` : `Removed ${name}.`);
  };

  const cancelVehicle = () => {
    const n = v.riders.to.length + v.riders.from.length;
    if (!confirm(`Cancel ${v.label}?${n ? ` Its ${plural(n, "rider")} will be told and need to pick another ride.` : ""}`)) return;
    void run(`cancel:${v.id}`, () => api(vbase, { method: "DELETE" }), `Cancelled ${v.label}.`);
  };

  return (
    <section className={`card tr-vehicle${needsChaperone ? " tr-vehicle-flag" : ""}${v.status === "pending_approval" ? " tr-vehicle-pending" : ""}`} aria-labelledby={`tr-v-${v.id}`}>
      <header className="tr-vehicle-head">
        <h3 id={`tr-v-${v.id}`}>{v.label}</h3>
        <span className="badges">
          <Badge tone="info">{kindLabel(v)}</Badge>
          {v.status === "pending_approval" && <Badge tone="warn">Pending approval</Badge>}
          {v.leg !== "both" && <Badge>{v.leg === "to" ? "There only" : "Home only"}</Badge>}
        </span>
      </header>

      {editing ? (
        <VehicleForm
          initial={v}
          pickupLocations={board.pickupLocations}
          busy={busy === `edit:${v.id}`}
          onCancel={() => setEditing(false)}
          onSubmit={async (input: VehicleInput) => {
            if (await run(`edit:${v.id}`, () => api(vbase, { method: "PATCH", body: input }), `Saved ${input.label}.`)) setEditing(false);
          }}
        />
      ) : (
        <>
          <dl className="tr-vfacts">
            <div>
              <dt>Leaves</dt>
              <dd>{fmtDeparture(time)}</dd>
            </div>
            <div>
              <dt>From</dt>
              <dd>
                <Place name={place} mapUrl={mapUrl} />
              </dd>
            </div>
            <div>
              <dt>Seats left</dt>
              <dd className={seats <= 0 ? "tr-full" : undefined}>{seats <= 0 ? "Full" : `${seats} of ${v.capacity}`}</dd>
            </div>
            {boarded !== null && riders.length > 0 && (
              <div>
                <dt>On board</dt>
                <dd className={boarded < riders.length ? "tr-warn-text" : "tr-good-text"}>
                  {boarded} of {riders.length}
                </dd>
              </div>
            )}
          </dl>
          {v.notes && <p className="small tr-notes">{v.notes}</p>}

          {v.kind === "car" ? (
            <p className="small tr-driver">
              <span className="muted">Driver:</span> {v.driverName ?? "Not given"} <PhoneLink phone={v.driverPhone} />
              {v.offeredBy && <span className="muted block">Offered by {v.offeredBy.name}</span>}
            </p>
          ) : null}
          {v.kind === "car" && (can || v.miles != null) && <MilesRow v={v} can={can} busy={busy} run={run} />}
          {v.kind === "car" ? null : (
            <div className="tr-chaperones">
              <span className="muted small">
                Chaperone{v.chaperoneMax === 1 ? "" : "s"} ({v.chaperones.length}/{v.chaperoneMax})
              </span>
              {v.chaperones.length === 0 ? (
                <p className="tr-flag-text">No chaperone yet</p>
              ) : (
                <ul className="tr-plain">
                  {v.chaperones.map((c) => {
                    const self = c.email.toLowerCase() === board.me.email.toLowerCase();
                    return (
                      <li key={c.email} className="tr-person-row">
                        <span className="small">
                          {c.name ?? c.email}
                          {self && " (you)"} <PhoneLink phone={c.phone} />
                        </span>
                        {(self || can) && (
                          <button type="button" className="btn btn-xs btn-ghost" disabled={!!busy} onClick={() => removeChaperone(c.email, c.name ?? c.email, self)}>
                            {self ? "Step down" : "Remove"}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {needsChaperone && v.chaperones.length > 0 && <p className="tr-flag-text">Needs {v.chaperoneMin - v.chaperones.length} more</p>}
              {v.status !== "cancelled" && !mine && roomForChaperone && !signUp && (
                <button type="button" className="btn btn-small btn-primary" disabled={!!busy} onClick={startSignUp}>
                  {busy === `chap:${v.id}` ? "Signing up…" : "Chaperone this bus"}
                </button>
              )}
              {signUp && (
                <form className="tr-inline-form" onSubmit={submitSignUp}>
                  {signUp.loading ? (
                    <Loading label="Loading your profile…" />
                  ) : (
                    <>
                      <label htmlFor={`tr-chphone-${v.id}`} className="small">
                        Your cell phone (shown to riders, other mentors and on the parent page)
                      </label>
                      <span className="input-row">
                        <input id={`tr-chphone-${v.id}`} type="tel" autoComplete="tel" value={signUp.phone} onChange={(e) => setSignUp({ ...signUp, phone: e.target.value })} required />
                        <button type="submit" className="btn btn-primary btn-small" disabled={!!busy || !signUp.phone.trim()}>
                          {busy === `chap:${v.id}` ? "Signing up…" : "Sign me up"}
                        </button>
                        <button type="button" className="btn btn-small" onClick={() => setSignUp(null)}>
                          Cancel
                        </button>
                      </span>
                    </>
                  )}
                </form>
              )}
              {can && roomForChaperone && !assigning && (
                <button type="button" className="btn-link small" onClick={() => setAssigning(true)}>
                  Assign a mentor…
                </button>
              )}
              {assigning && <AssignChaperoneForm busy={busy === `achap:${v.id}`} onCancel={() => setAssigning(false)} onSubmit={async (input) => {
                if (await run(`achap:${v.id}`, () => api(`${vbase}/chaperones`, { method: "POST", body: input }), `Assigned ${input.name || input.email}.`)) setAssigning(false);
              }} />}
            </div>
          )}

          <h4 className="tr-riders-h">
            Riders <span className="muted small">{riders.length}</span>
          </h4>
          {riders.length === 0 ? (
            <p className="muted small">Nobody yet.</p>
          ) : (
            <ul className="tr-people">
              {riders.map((p) => (
                <li key={p.userId} className="tr-person-row">
                  <PersonCell p={p}>{v.boarded?.[leg]?.includes(p.userId) && <Badge tone="good">On board</Badge>}</PersonCell>
                  {can && <MoveMenu p={p} leg={leg} vehicles={props.vehicles} current={`v:${v.id}`} onMove={props.assign} onClear={props.clear} busy={busy} />}
                </li>
              ))}
            </ul>
          )}
          {waitlist.length > 0 && (
            <>
              <h4 className="tr-riders-h">
                Waiting list <span className="muted small">{waitlist.length}</span>
              </h4>
              <ol className="tr-people tr-waitlist">
                {waitlist.map((p, i) => (
                  <li key={p.userId} className="tr-person-row">
                    <PersonCell p={p}>
                      <span className="muted small block">#{i + 1} · gets the next free seat</span>
                    </PersonCell>
                    {can && <MoveMenu p={p} leg={leg} vehicles={props.vehicles} current={`w:${v.id}`} onMove={props.assign} onClear={props.clear} busy={busy} />}
                  </li>
                ))}
              </ol>
            </>
          )}
          {riders.length > 0 && v.status !== "cancelled" && (
            <p className="tr-rollcall-link">
              <Link className="btn btn-small" to={rollCallUrl}>
                Roll call
              </Link>
            </p>
          )}

          {can && (
            <div className="btn-row tr-vehicle-actions">
              {v.status === "pending_approval" && (
                <button type="button" className="btn btn-primary btn-xs" disabled={!!busy} onClick={() => run(`approve:${v.id}`, () => api(`${vbase}/approve`, { method: "POST" }), `Approved ${v.label}.`)}>
                  Approve
                </button>
              )}
              <button type="button" className="btn btn-xs" disabled={!!busy} onClick={() => setEditing(true)}>
                Edit
              </button>
              <button type="button" className="btn btn-xs btn-danger-outline" disabled={!!busy} onClick={cancelVehicle}>
                {busy === `cancel:${v.id}` ? "Cancelling…" : `Cancel ${v.kind}`}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function AssignChaperoneForm(props: { busy: boolean; onSubmit: (c: ChaperoneInput) => void; onCancel: () => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  return (
    <form
      className="tr-inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit({ email: email.trim(), name: name.trim() || null, phone: phone.trim() || null });
      }}
    >
      <input type="email" aria-label="Mentor's Google email" placeholder="mentor@team3467.org" value={email} onChange={(e) => setEmail(e.target.value)} required />
      <input type="text" aria-label="Mentor's name" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <input type="tel" aria-label="Mentor's phone" placeholder="Phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
      <span className="btn-row">
        <button type="submit" className="btn btn-primary btn-xs" disabled={props.busy || !email.trim()}>
          {props.busy ? "Assigning…" : "Assign"}
        </button>
        <button type="button" className="btn btn-xs" onClick={props.onCancel}>
          Cancel
        </button>
      </span>
    </form>
  );
}

/** Round-trip miles for a car (coordinators edit; everyone sees it once set). */
function MilesRow({ v, can, busy, run }: { v: VehicleDto; can: boolean; busy: string | null; run: Run }) {
  const [draft, setDraft] = useState(v.miles == null ? "" : String(v.miles));
  const [problem, setProblem] = useState<string | null>(null);
  const key = `miles:${v.id}`;
  if (!can) return <p className="small tr-miles">Miles (round trip): {v.miles}</p>;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const miles = parseMiles(draft);
    if (miles !== null && Number.isNaN(miles)) return setProblem("Enter miles as a number, e.g. 42.5.");
    setProblem(null);
    await run(key, () => api(`/api/transport/vehicles/${v.id}/miles`, { method: "PUT", body: { miles } }), miles === null ? "Miles cleared." : `Saved ${miles} miles for ${v.label}.`);
  };
  const parsed = parseMiles(draft);
  const changed = !Number.isNaN(parsed) && parsed !== (v.miles ?? null);
  return (
    <form className="tr-miles" onSubmit={submit}>
      <label htmlFor={`tr-miles-${v.id}`} className="small">
        Miles driven (round trip, for the mileage log)
      </label>
      <span className="input-row">
        <input id={`tr-miles-${v.id}`} type="number" inputMode="decimal" min={0} max={5000} step="0.1" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="e.g. 84" />
        <button type="submit" className="btn btn-xs" disabled={!!busy || !changed}>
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

/** Everyone the board knows about, for the "add a rider" picker on shuttles. */
function knownPeople(board: TransportBoard): PersonRef[] {
  const seen = new Map<string, PersonRef>();
  const add = (p: PersonRef) => {
    if (!seen.has(p.userId)) seen.set(p.userId, p);
  };
  for (const leg of LEGS) {
    (board.noAnswer[leg] ?? []).forEach(add);
    (board.buckets[leg] ?? []).forEach((b) => b.people.forEach(add));
  }
  for (const v of board.vehicles) {
    v.riders.to.forEach(add);
    v.riders.from.forEach(add);
    (v.shuttleRiders ?? []).forEach(add);
    v.waitlist?.to.forEach(add);
    v.waitlist?.from.forEach(add);
  }
  board.pendingSignups.forEach(add);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Daily hotel ↔ venue shuttles for multi-day events, in day order. Shown whichever leg is selected. */
function ShuttleSection({ shuttles, board, busy, run }: { shuttles: VehicleDto[]; board: TransportBoard; busy: string | null; run: Run }) {
  const people = useMemo(() => knownPeople(board), [board]);
  return (
    <section className="tr-shuttles" aria-labelledby="tr-shuttles-h">
      <h2 id="tr-shuttles-h">Daily shuttles</h2>
      <p className="muted small">One shuttle per day between the hotel and the venue. Students sign up day by day on My rides.</p>
      <div className="tr-board">
        {shuttles.map((v) => (
          <ShuttleCard key={v.id} v={v} board={board} people={people} busy={busy} run={run} />
        ))}
      </div>
    </section>
  );
}

function ShuttleCard({ v, board, people, busy, run }: { v: VehicleDto; board: TransportBoard; people: PersonRef[]; busy: string | null; run: Run }) {
  const can = board.canEdit;
  const vbase = `/api/transport/vehicles/${v.id}`;
  const [editing, setEditing] = useState(false);
  const riders = v.shuttleRiders ?? [];
  const left = Math.max(0, v.capacity - riders.length);
  const boarded = boardedCount(v, "day");
  const day = v.serviceDate ? fmtServiceDate(v.serviceDate) : null;
  const candidates = people.filter((p) => !riders.some((r) => r.userId === p.userId));
  const [adding, setAdding] = useState("");
  const addingPerson = candidates.find((x) => x.userId === adding) ?? null;
  const setRider = (p: PersonRef, on: boolean) =>
    run(`shuttle:${v.id}:${p.userId}`, () => api(`${vbase}/shuttle-riders`, { method: "POST", body: { userId: p.userId, on } }), on ? `Added ${p.name} to ${v.label}.` : `Took ${p.name} off ${v.label}.`);
  const cancel = () => {
    if (!confirm(`Cancel ${v.label}${day ? ` on ${day}` : ""}?${riders.length ? ` Its ${plural(riders.length, "rider")} will be told.` : ""}`)) return;
    void run(`cancel:${v.id}`, () => api(vbase, { method: "DELETE" }), `Cancelled ${v.label}.`);
  };
  return (
    <section className="card tr-vehicle tr-shuttle" aria-labelledby={`tr-v-${v.id}`}>
      <header className="tr-vehicle-head">
        <h3 id={`tr-v-${v.id}`}>{day ?? v.label}</h3>
        <span className="badges">
          <Badge tone="info">{day ? v.label : "Daily shuttle"}</Badge>
          {v.status === "pending_approval" && <Badge tone="warn">Pending approval</Badge>}
        </span>
      </header>
      {editing ? (
        <VehicleForm
          initial={v}
          pickupLocations={board.pickupLocations}
          busy={busy === `edit:${v.id}`}
          onCancel={() => setEditing(false)}
          onSubmit={async (input: VehicleInput) => {
            if (await run(`edit:${v.id}`, () => api(vbase, { method: "PATCH", body: input }), `Saved ${input.label}.`)) setEditing(false);
          }}
        />
      ) : (
        <>
          <dl className="tr-vfacts">
            <div>
              <dt>To the venue</dt>
              <dd>{v.departAt ? fmtTime(v.departAt) : "Time not set"}</dd>
            </div>
            <div>
              <dt>Back</dt>
              <dd>{v.returnAt ? fmtTime(v.returnAt) : "Time not set"}</dd>
            </div>
            <div>
              <dt>From</dt>
              <dd>
                <Place name={v.departLocation} mapUrl={v.departMapUrl} />
              </dd>
            </div>
            <div>
              <dt>Seats left</dt>
              <dd className={left <= 0 ? "tr-full" : undefined}>{left <= 0 ? "Full" : `${left} of ${v.capacity}`}</dd>
            </div>
            {boarded !== null && riders.length > 0 && (
              <div>
                <dt>On board</dt>
                <dd className={boarded < riders.length ? "tr-warn-text" : "tr-good-text"}>
                  {boarded} of {riders.length}
                </dd>
              </div>
            )}
          </dl>
          {v.notes && <p className="small tr-notes">{v.notes}</p>}
          {v.chaperones.length > 0 && (
            <p className="small">
              <span className="muted">Chaperone:</span>{" "}
              {v.chaperones.map((c, i) => (
                <span key={c.email}>
                  {i > 0 && ", "}
                  {c.name ?? c.email} <PhoneLink phone={c.phone} />
                </span>
              ))}
            </p>
          )}
          <h4 className="tr-riders-h">
            Riders <span className="muted small">{riders.length}</span>
          </h4>
          {riders.length === 0 ? (
            <p className="muted small">Nobody yet.</p>
          ) : (
            <ul className="tr-people">
              {riders.map((p) => (
                <li key={p.userId} className="tr-person-row">
                  <PersonCell p={p}>{v.boarded?.day?.includes(p.userId) && <Badge tone="good">On board</Badge>}</PersonCell>
                  {can && (
                    <button type="button" className="btn btn-xs btn-ghost" disabled={!!busy} onClick={() => setRider(p, false)} aria-label={`Take ${p.name} off ${v.label}${day ? ` on ${day}` : ""}`}>
                      {busy === `shuttle:${v.id}:${p.userId}` ? "Removing…" : "Remove"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {can && v.status !== "cancelled" && candidates.length > 0 && (
            <span className="tr-move-row tr-add-rider">
              <select
                className="tr-move"
                aria-label={`Add a rider to ${v.label}${day ? ` on ${day}` : ""}`}
                value={candidates.some((x) => x.userId === adding) ? adding : ""}
                disabled={!!busy || left <= 0}
                onChange={(e) => setAdding(e.target.value)}
              >
                <option value="">{left <= 0 ? "Full" : "Add a rider…"}</option>
                {candidates.map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-xs btn-primary tr-move-go"
                disabled={!!busy || left <= 0 || !addingPerson}
                onClick={async () => {
                  if (addingPerson && (await setRider(addingPerson, true))) setAdding("");
                }}
                aria-label={addingPerson ? `Add ${addingPerson.name} to ${v.label}${day ? ` on ${day}` : ""}` : "Add the chosen rider"}
              >
                {addingPerson && busy === `shuttle:${v.id}:${addingPerson.userId}` ? "Adding…" : "Add"}
              </button>
            </span>
          )}
          <div className="btn-row tr-vehicle-actions">
            {riders.length > 0 && v.status !== "cancelled" && (
              <Link className="btn btn-small" to={`/transport/events/${encodeURIComponent(board.event.id)}/rollcall/${v.id}?leg=day`}>
                Roll call
              </Link>
            )}
            {can && (
              <>
                <button type="button" className="btn btn-xs" disabled={!!busy} onClick={() => setEditing(true)}>
                  Edit
                </button>
                <button type="button" className="btn btn-xs btn-danger-outline" disabled={!!busy} onClick={cancel}>
                  {busy === `cancel:${v.id}` ? "Cancelling…" : "Cancel shuttle"}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
