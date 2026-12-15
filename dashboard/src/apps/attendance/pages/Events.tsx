import { useMemo } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import type { EventSummary } from "../../../../../src/api/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useMe } from "../../../components";
import { fmtWhen, hoursCategoryLabel } from "../../../format";

const DAY = 86_400_000;

export function EventsPage() {
  const me = useMe();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const when = params.get("when") === "past" ? "past" : "upcoming";
  const type = params.get("type") ?? "";

  // Round "now" to the minute so the URL (and the fetch) is stable across renders.
  const query = useMemo(() => {
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    // Upcoming starts at local midnight today, so today's events stay visible.
    const [from, to] = when === "upcoming" ? [new Date(now).setHours(0, 0, 0, 0), now + 365 * DAY] : [now - 2 * 365 * DAY, now];
    const q = new URLSearchParams({ from: String(from), to: String(to) });
    if (type) q.set("type", type);
    return q.toString();
  }, [when, type]);

  const { data, error, loading, reload } = useApi<{ events: EventSummary[] }>(`/api/events?${query}`);
  const events = useMemo(() => {
    const list = data?.events ?? [];
    return when === "past" ? [...list].reverse() : list;
  }, [data, when]);

  const set = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    setParams(p, { replace: true });
  };

  return (
    <>
      <PageHeader title="Events">
        <a className="btn btn-small" href={`/api/export/events.csv?${query}`} download>
          Download CSV
        </a>
      </PageHeader>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Upcoming or past">
          <button type="button" aria-pressed={when === "upcoming"} onClick={() => set("when", "")}>
            Upcoming
          </button>
          <button type="button" aria-pressed={when === "past"} onClick={() => set("when", "past")}>
            Past
          </button>
        </div>
        <label className="inline-field">
          <span>Type</span>
          <select value={type} onChange={(e) => set("type", e.target.value)}>
            <option value="">All types</option>
            {me.types.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {loading && !data ? (
        <Loading />
      ) : events.length === 0 && !error ? (
        <div className="empty">No {when} events{type ? " of this type" : ""}.</div>
      ) : (
        <div className="table-wrap">
          <table className="table table-click table-stack">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Event</th>
                <th scope="col">Type</th>
                <th scope="col">Status</th>
                <th scope="col" className="num" title="Attending">
                  <span aria-hidden="true">✅</span>
                  <span className="sr-only">Attending</span>
                </th>
                <th scope="col" className="num" title="Not attending">
                  <span aria-hidden="true">❌</span>
                  <span className="sr-only">Not attending</span>
                </th>
                <th scope="col" className="num" title="No response">
                  <span aria-hidden="true">⏳</span>
                  <span className="sr-only">No response</span>
                </th>
                <th scope="col" className="num">Checked in</th>
                <th scope="col" className="num">Slips missing</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => (
                <tr key={e.id} onClick={() => navigate(`/attendance/events/${e.id}`)} className={e.status === "cancelled" ? "row-cancelled" : undefined}>
                  <td className="nowrap" data-label="When">{fmtWhen(e.startAt, e.endAt, e.allDay)}</td>
                  <td className="stack-title" data-label="Event">
                    <Link to={`/attendance/events/${e.id}`} onClick={(ev) => ev.stopPropagation()}>
                      {e.title}
                    </Link>
                  </td>
                  <td data-label="Type">
                    {e.typeName}
                    {e.hoursCategory && e.hoursCategory !== "core" && <span className="muted small block">{hoursCategoryLabel(e.hoursCategory)}</span>}
                  </td>
                  <td data-label="Status">
                    <EventStatusBadges e={e} />
                  </td>
                  <td data-label="Attending" className="num">{e.counts.attending}</td>
                  <td data-label="Not attending" className="num">{e.counts.notAttending}</td>
                  <td data-label="No response" className="num">{e.counts.noResponse}</td>
                  <td data-label="Checked in" className="num">{e.counts.checkedIn}</td>
                  <td data-label="Slips missing" className="num">{e.counts.slipsMissing === null ? <span className="muted">—</span> : e.counts.slipsMissing}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function EventStatusBadges({ e }: { e: EventSummary }) {
  return (
    <span className="badges">
      {e.status === "cancelled" ? (
        <Badge tone="bad">Cancelled</Badge>
      ) : e.published ? (
        <Badge tone="good">Posted</Badge>
      ) : (
        <Badge>Not posted</Badge>
      )}
      {e.locked && e.status !== "cancelled" && <Badge tone="warn">Responses closed</Badge>}
    </span>
  );
}
