import { useMemo } from "react";
import { Link } from "react-router-dom";
import type { EventSummary } from "../../../../src/api/types";
import { Loading, useApi } from "../../components";
import { fmtWhen } from "../../format";

const DAY = 86_400_000;

/** Hub home tile body: the next few events with their response counts. */
export function AttendanceHomeCard() {
  const query = useMemo(() => {
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    return new URLSearchParams({ from: String(new Date(now).setHours(0, 0, 0, 0)), to: String(now + 60 * DAY) }).toString();
  }, []);
  const { data, error, loading } = useApi<{ events: EventSummary[] }>(`/api/events?${query}`);

  if (loading) return <Loading />;
  if (error) return <p className="muted small">Couldn't load events: {error}</p>;
  const next = (data?.events ?? []).filter((e) => e.status === "scheduled").slice(0, 3);
  if (!next.length) return <p className="muted small">No events in the next 60 days.</p>;
  return (
    <ul className="home-list">
      {next.map((e) => (
        <li key={e.id}>
          <Link to={`/attendance/events/${encodeURIComponent(e.id)}`}>{e.title}</Link>
          <span className="muted small block">{fmtWhen(e.startAt, e.endAt, e.allDay)}</span>
          <span className="small block">
            {e.counts.attending} attending · {e.counts.noResponse} no answer
            {e.counts.slipsMissing ? ` · ${e.counts.slipsMissing} slips missing` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}
