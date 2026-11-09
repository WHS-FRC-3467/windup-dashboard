import { useId, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { PreviewResult, RulePreviewItem, TrackEventInput, TransportBoard, TransportEventSummary } from "../../../../../src/apps/transport/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useMe } from "../../../components";
import { dayStart, fmtDate, fmtDateTime, fmtWhen, isoDay } from "../../../format";
import { mileageCsvUrl, trackable } from "../logic";
import { plural } from "../shared";

/** Mentor list of upcoming events that need transport. */
export function TransportEventsPage() {
  const { data, error, loading, reload } = useApi<{ events: TransportEventSummary[] }>("/api/transport/events");
  const events = data?.events ?? [];
  const manager = useMe().transportManager;
  const [panel, setPanel] = useState<"add" | "miles" | null>(null);
  const toggle = (p: "add" | "miles") => setPanel(panel === p ? null : p);
  return (
    <>
      <PageHeader title="Transport">
        {manager && (
          <button type="button" className="btn btn-small" aria-expanded={panel === "add"} onClick={() => toggle("add")}>
            + Add an event
          </button>
        )}
        <button type="button" className="btn btn-small" aria-expanded={panel === "miles"} onClick={() => toggle("miles")}>
          Mileage log (CSV)
        </button>
      </PageHeader>
      <p className="muted small">Upcoming events that need transport. Open one to see buses, cars and who hasn't answered.</p>
      {panel === "add" && <TrackEventPanel onClose={() => setPanel(null)} />}
      {panel === "miles" && <MileagePanel />}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : events.length === 0 && !error ? (
        <div className="empty">
          No upcoming events need transport. Events are picked up from the calendar by the keyword rules in Settings → Windup Transport.
        </div>
      ) : (
        <ul className="tr-event-list">
          {events.map((e) => (
            <li key={e.id}>
              <Link to={`/transport/events/${encodeURIComponent(e.id)}`} className={`card tr-event-row${e.status === "cancelled" || !e.enabled ? " tr-dim" : ""}`}>
                <span className="tr-event-main">
                  <span className="tr-event-title">{e.title}</span>
                  <span className="muted small block">
                    {fmtWhen(e.startAt, e.endAt, e.allDay)}
                    {e.location ? ` · ${e.location}` : ""}
                  </span>
                  <TransportStatusBadges e={e} />
                </span>
                <EventCounts e={e} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function TransportStatusBadges({ e }: { e: TransportEventSummary }) {
  return (
    <span className="badges">
      {e.status === "cancelled" ? (
        <Badge tone="bad">Cancelled</Badge>
      ) : !e.enabled ? (
        <Badge>Transport off</Badge>
      ) : e.closed ? (
        <Badge tone="warn">Sign-ups closed</Badge>
      ) : (
        <Badge tone="good" title={e.deadlineAt ? `Closes ${fmtDateTime(e.deadlineAt)}` : undefined}>
          Open{e.deadlineAt ? ` until ${fmtDateTime(e.deadlineAt)}` : ""}
        </Badge>
      )}
      {e.counts.busesWithoutChaperone > 0 && e.status !== "cancelled" && (
        <Badge tone="bad">{plural(e.counts.busesWithoutChaperone, "bus", "buses")} without a chaperone</Badge>
      )}
      {e.counts.pendingApprovals > 0 && <Badge tone="warn">{e.counts.pendingApprovals} to approve</Badge>}
      {e.manual && <Badge tone="info">Added by hand</Badge>}
    </span>
  );
}

function EventCounts({ e }: { e: TransportEventSummary }) {
  const c = e.counts;
  const items: { value: number; label: string; tone?: string }[] = [
    { value: c.answered, label: "answered" },
    { value: c.noAnswer, label: "no answer", tone: c.noAnswer ? "warn" : undefined },
    { value: c.seatsLeft, label: "seats left" },
    { value: c.slipsMissing, label: "slips missing", tone: c.slipsMissing ? "bad" : undefined },
  ];
  return (
    <span className="tr-counts">
      {items.map((i) => (
        <span key={i.label} className={`tr-count${i.tone ? ` tr-count-${i.tone}` : ""}`}>
          <span className="tr-count-value">{i.value}</span>
          <span className="tr-count-label">{i.label}</span>
        </span>
      ))}
    </span>
  );
}

/** Coordinators: track a calendar event that no keyword rule caught. */
function TrackEventPanel({ onClose }: { onClose: () => void }) {
  const uid = useId();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useApi<PreviewResult>("/api/transport/preview");
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const items = data ? trackable(data.items) : [];

  const track = async (i: RulePreviewItem) => {
    const key = `${i.calendarId}:${i.gcalEventId}`;
    setBusy(key);
    setProblem(null);
    try {
      const body: TrackEventInput = { calendarId: i.calendarId!, gcalEventId: i.gcalEventId!, buses: [] };
      const board = await api<TransportBoard>("/api/transport/events", { method: "POST", body });
      navigate(`/transport/events/${encodeURIComponent(board.event.id)}`);
    } catch (e) {
      setProblem(`Couldn't add ${i.title}: ${errorMessage(e)}`);
      setBusy(null);
    }
  };

  return (
    <section className="card tr-track" aria-labelledby={`${uid}-h`}>
      <div className="page-header">
        <h2 id={`${uid}-h`}>Add an event</h2>
        <button type="button" className="btn btn-small btn-ghost" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="muted small">
        Upcoming calendar events that no transport rule caught. Track one to give it a transport board; add buses on the board afterwards. To catch events like it
        automatically, add a rule in Settings → Windup Transport.
      </p>
      {problem && <ErrorBox message={problem} />}
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading label="Checking the calendar…" />
      ) : data && items.length === 0 ? (
        <div className="empty">Every upcoming calendar event is already tracked or caught by a rule.</div>
      ) : (
        <ul className="tr-people tr-track-list">
          {items.map((i) => {
            const key = `${i.calendarId}:${i.gcalEventId}`;
            return (
              <li key={key} className="tr-person-row">
                <span>
                  <strong>{i.title}</strong>
                  <span className="muted small block">
                    {i.allDay ? fmtDate(i.startAt) : fmtDateTime(i.startAt)}
                    {i.location ? ` · ${i.location}` : ""}
                  </span>
                </span>
                <button type="button" className="btn btn-primary btn-xs" disabled={!!busy} onClick={() => track(i)} aria-label={`Track ${i.title}`}>
                  {busy === key ? "Adding…" : "Track"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Mileage log download for a date range (drivers' round-trip miles per event). */
function MileagePanel() {
  const uid = useId();
  const now = Date.now();
  const [from, setFrom] = useState(isoDay(now - 90 * 86_400_000));
  const [to, setTo] = useState(isoDay(now));
  const bad = !!from && !!to && from > to;
  return (
    <section className="card tr-mileage" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Mileage log</h2>
      <p className="muted small">Round-trip miles for each car, by event: for reimbursement or volunteer hours. Drivers or coordinators enter miles on the car after the event.</p>
      <div className="input-row tr-mileage-row">
        <span className="field">
          <label htmlFor={`${uid}-from`}>From</label>
          <input id={`${uid}-from`} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </span>
        <span className="field">
          <label htmlFor={`${uid}-to`}>To</label>
          <input id={`${uid}-to`} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </span>
        {bad ? (
          <span className="error-text small" role="alert">
            “From” must be before “To”.
          </span>
        ) : (
          <a className="btn btn-primary btn-small" href={mileageCsvUrl(from, to, dayStart)} download>
            Download CSV
          </a>
        )}
      </div>
    </section>
  );
}
