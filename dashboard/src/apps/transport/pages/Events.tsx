import { Link } from "react-router-dom";
import type { TransportEventSummary } from "../../../../../src/apps/transport/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { fmtDateTime, fmtWhen } from "../../../format";
import { plural } from "../shared";

/** Mentor list of upcoming events that need transport. */
export function TransportEventsPage() {
  const { data, error, loading, reload } = useApi<{ events: TransportEventSummary[] }>("/api/transport/events");
  const events = data?.events ?? [];
  return (
    <>
      <PageHeader title="Transport" />
      <p className="muted small">Upcoming events that need transport. Open one to see buses, cars and who hasn't answered.</p>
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
