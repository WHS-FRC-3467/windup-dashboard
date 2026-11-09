import { Link } from "react-router-dom";
import type { Leg, MyTransport, MyTransportEvent, TransportEventSummary } from "../../../../src/apps/transport/types";
import { Loading, useApi } from "../../components";
import { fmtTime, fmtWhen } from "../../format";
import { LEG_LABELS, LEGS, MODE_LABELS, legTime, plural } from "./shared";

/** Hub home tile (mentors): the next few transport events. */
export function TransportHomeCard() {
  const { data, error, loading } = useApi<{ events: TransportEventSummary[] }>("/api/transport/events");
  if (loading) return <Loading />;
  if (error) return <p className="muted small">Couldn't load transport: {error}</p>;
  const next = (data?.events ?? []).filter((e) => e.status === "scheduled" && e.enabled).slice(0, 3);
  if (!next.length) return <p className="muted small">No upcoming events need transport.</p>;
  return (
    <ul className="home-list">
      {next.map((e) => (
        <li key={e.id}>
          <Link to={`/transport/events/${encodeURIComponent(e.id)}`}>{e.title}</Link>
          <span className="muted small block">{fmtWhen(e.startAt, e.endAt, e.allDay)}</span>
          <span className="small block">
            {e.counts.seatsLeft} seats left · {e.counts.noAnswer} no answer
            {e.counts.pendingApprovals ? ` · ${e.counts.pendingApprovals} to approve` : ""}
          </span>
          {e.counts.busesWithoutChaperone > 0 && (
            <span className="small block tr-flag-text">⚠ {plural(e.counts.busesWithoutChaperone, "bus", "buses")} without a chaperone</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function rideSummary(e: MyTransportEvent, leg: Leg): string | null {
  const r = e.rides[leg];
  if (!r?.signup) return null;
  const v = r.vehicle;
  const t = v ? legTime(v, leg) : null;
  if (r.signup.waitlisted) return `Waiting list${r.signup.waitlistPosition ? ` #${r.signup.waitlistPosition}` : ""} for ${v?.label ?? MODE_LABELS[r.signup.mode]}`;
  return `${v ? v.label : MODE_LABELS[r.signup.mode]}${t ? `, ${fmtTime(t)}` : ""}${r.signup.approved ? "" : " (awaiting approval)"}`;
}

/** Hub home tile (students): my next event's ride. */
export function TransportStudentHomeCard() {
  const { data, error, loading } = useApi<MyTransport>("/api/transport/my");
  if (loading) return <Loading />;
  if (error) return <p className="muted small">Couldn't load your rides: {error}</p>;
  const e = (data?.events ?? []).find((x) => x.event.status === "scheduled");
  if (!e) return <p className="muted small">No upcoming events need transport.</p>;
  const legs = LEGS.map((l) => ({ l, s: rideSummary(e, l) }));
  const missing = legs.some((x) => !x.s);
  return (
    <div>
      <p className="small">
        <strong>{e.event.title}</strong>
        <span className="muted block">{fmtWhen(e.event.startAt, e.event.endAt, e.event.allDay)}</span>
      </p>
      {missing && !e.closed ? (
        <p className="small">
          <Link to="/transport/my">{legs.every((x) => !x.s) ? `Choose how you're getting to ${e.event.title}` : `Choose your ride ${legs.find((x) => !x.s)?.l === "to" ? "there" : "home"}`} →</Link>
        </p>
      ) : null}
      <ul className="home-list">
        {legs
          .filter((x) => x.s)
          .map((x) => (
            <li key={x.l} className="small">
              <span className="muted">{LEG_LABELS[x.l]}:</span> {x.s}
            </li>
          ))}
      </ul>
      {e.slip !== "verified" && e.slip !== "not_required" && <p className="small tr-flag-text">Your permission slip hasn't been approved yet.</p>}
    </div>
  );
}
