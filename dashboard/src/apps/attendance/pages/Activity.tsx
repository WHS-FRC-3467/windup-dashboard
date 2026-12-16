import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ActivityItem, ActivityResponse, EventSummary, PersonStats } from "../../../../../src/api/types";
import { api, errorMessage } from "../../../api";
import { Avatar, Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { dayStart, fmtDate, fmtDateTime } from "../../../format";

const DAY = 86_400_000;
const label = (s: string | null) => (s === "attending" ? "Attending" : s === "not_attending" ? "Not attending" : "—");

/** Slack mrkdwn → readable text: <url|label> → label, <url> → url, *bold* / _italic_ / ~strike~ markers dropped. */
export function slackToPlain(s: string): string {
  return s
    .replace(/<(?:https?:|mailto:)[^|>]*\|([^>]+)>/g, "$1")
    .replace(/<((?:https?:|mailto:)[^>]+)>/g, "$1")
    .replace(/(^|[\s(])[*_~]([^*_~\n]+)[*_~](?=[\s).,!?:;]|$)/gm, "$1$2")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function ActivityPage() {
  const [params, setParams] = useSearchParams();
  const user = params.get("user") ?? "";
  const event = params.get("event") ?? "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  // Bot DMs are hidden unless ticked (kept in the URL like the other filters; nothing is saved).
  const dms = params.get("dms") === "1";

  const query = useMemo(() => {
    const q = new URLSearchParams();
    if (dms) q.set("dms", "1");
    if (user) q.set("user", user);
    if (event) q.set("event", event);
    if (from) q.set("from", String(dayStart(from)));
    if (to) q.set("to", String(dayStart(to) + DAY));
    return q.toString();
  }, [user, event, from, to, dms]);

  const [items, setItems] = useState<ActivityItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    api<ActivityResponse>(`/api/activity?limit=100&${query}`, { signal: ctl.signal })
      .then((r) => {
        setItems(r.items);
        setNext(r.nextBefore);
      })
      .catch((e) => !ctl.signal.aborted && setError(errorMessage(e)))
      .finally(() => !ctl.signal.aborted && setLoading(false));
    return () => ctl.abort();
  }, [query, tick]);

  // The filters the list on screen belongs to: a "Load more" that comes back after they changed
  // is for a list that is gone, and must not be added to the new one.
  const current = useRef(query);
  current.current = query;
  const loadMore = async () => {
    if (next === null) return;
    const asked = query;
    setLoading(true);
    try {
      const r = await api<ActivityResponse>(`/api/activity?limit=100&before=${encodeURIComponent(next)}&${asked}`);
      if (current.current !== asked) return;
      setItems((cur) => [...cur, ...r.items]);
      setNext(r.nextBefore);
    } catch (e) {
      if (current.current === asked) setError(errorMessage(e));
    } finally {
      if (current.current === asked) setLoading(false);
    }
  };

  // Filter options.
  const people = useApi<{ people: PersonStats[] }>("/api/people");
  const eventsQuery = useMemo(() => {
    const now = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    return `/api/events?from=${now - 365 * DAY}&to=${now + 365 * DAY}`;
  }, []);
  const events = useApi<{ events: EventSummary[] }>(eventsQuery);

  const set = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    setParams(p, { replace: true });
  };
  const hasFilters = !!(user || event || from || to);

  return (
    <>
      <PageHeader title="Activity">
        <a className="btn btn-small" href={`/api/export/activity.csv?${query}`} download>
          Download CSV
        </a>
      </PageHeader>
      <form className="toolbar filters" onSubmit={(e) => e.preventDefault()} aria-label="Filters">
        <label className="inline-field">
          <span>Person</span>
          <select value={user} onChange={(e) => set("user", e.target.value)}>
            <option value="">Everyone</option>
            {user && !people.data?.people.some((p) => p.userId === user) && <option value={user}>{user}</option>}
            {people.data?.people.map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-field">
          <span>Event</span>
          <select value={event} onChange={(e) => set("event", e.target.value)}>
            <option value="">All events</option>
            {event && !events.data?.events.some((x) => x.id === event) && <option value={event}>{event}</option>}
            {events.data?.events
              .slice()
              .reverse()
              .map((x) => (
                <option key={x.id} value={x.id}>
                  {fmtDate(x.startAt)} — {x.title}
                </option>
              ))}
          </select>
        </label>
        <label className="inline-field">
          <span>From</span>
          <input type="date" value={from} onChange={(e) => set("from", e.target.value)} />
        </label>
        <label className="inline-field">
          <span>To</span>
          <input type="date" value={to} onChange={(e) => set("to", e.target.value)} />
        </label>
        <label className="checkbox inline-check">
          <input type="checkbox" checked={dms} onChange={(e) => set("dms", e.target.checked ? "1" : "")} /> Show bot DMs
        </label>
        {hasFilters && (
          <button type="button" className="btn btn-small btn-ghost" onClick={() => setParams({}, { replace: true })}>
            Clear filters
          </button>
        )}
      </form>

      {error && <ErrorBox message={error} onRetry={() => setTick((t) => t + 1)} />}
      {items.length === 0 && loading ? (
        <Loading />
      ) : items.length === 0 ? (
        <div className="empty">No activity{hasFilters ? " matches these filters" : " yet"}.</div>
      ) : (
        <ol className="feed">
          {items.map((a) => (
            <li key={a.key} className={`feed-item feed-${a.kind}`}>
              <Avatar src={a.avatar} name={a.userName} />
              {a.dm ? (
                <DmItem a={a} />
              ) : (
              <div className="feed-text">
                <div>
                  <Link to={`/attendance/people/${encodeURIComponent(a.userId)}`}>
                    <strong>{a.userName}</strong>
                  </Link>{" "}
                  {a.kind === "slip_submitted" ? (
                    <>
                      📝 uploaded a permission slip
                      {a.slip?.files ? ` (${a.slip.files} photo${a.slip.files === 1 ? "" : "s"})` : ""} for{" "}
                    </>
                  ) : a.kind === "slip_verified" ? (
                    <>
                      ✅ had their permission slip <strong>verified</strong> for{" "}
                    </>
                  ) : a.kind === "slip_paper" ? (
                    <>
                      ✅ handed in a <strong>paper</strong> permission slip for{" "}
                    </>
                  ) : a.kind === "slip_rejected" ? (
                    <>
                      ⚠️ had their permission slip <strong>rejected</strong> for{" "}
                    </>
                  ) : a.kind === "slip_cleared" ? (
                    <>
                      had their permission slip status <strong>cleared</strong> for{" "}
                    </>
                  ) : a.kind === "first" ? (
                    <>
                      signed up as <strong>{label(a.action)}</strong> for{" "}
                    </>
                  ) : a.kind === "changed" ? (
                    <>
                      changed <strong>{label(a.previous)}</strong> → <strong>{label(a.action)}</strong> for{" "}
                    </>
                  ) : (
                    <>
                      tried to respond <strong>{label(a.action)}</strong> after responses closed for{" "}
                    </>
                  )}
                  <EventLink a={a} />
                </div>
                <div className="muted small">
                  <time dateTime={new Date(a.at).toISOString()}>{fmtDateTime(a.at)}</time>
                  {a.source === "reminder_dm" && " · from reminder DM"}
                  {a.source === "checkin" && " · set by check-in"}
                  {a.source === "slack_import" && " · imported from Slack history (before Windup Attendance)"}
                  {a.slip?.by && ` · by ${a.slip.by}`}
                  {a.kind === "slip_rejected" && a.slip?.note && <span className="block">“{a.slip.note}”</span>}
                  {a.kind === "rejected_late" && (
                    <>
                      {" "}
                      <Badge tone="warn">Rejected (late)</Badge>
                    </>
                  )}
                </div>
              </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {next !== null && (
        <div className="center">
          <button type="button" className="btn" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </>
  );
}

function EventLink({ a }: { a: ActivityItem }) {
  if (!a.eventId) return null;
  return (
    <>
      <Link to={`/attendance/events/${encodeURIComponent(a.eventId)}`}>{a.eventTitle ?? a.eventId}</Link>
      {a.eventStart > 0 && <span className="muted"> ({fmtDate(a.eventStart)})</span>}
    </>
  );
}

/** A DM the bot sent (or failed to send): what it was for and the message itself. */
function DmItem({ a }: { a: ActivityItem }) {
  const dm = a.dm!;
  return (
    <div className="feed-text">
      <div>
        🤖 Bot {dm.ok ? "sent" : "couldn't send"}{" "}
        <Link to={`/attendance/people/${encodeURIComponent(a.userId)}`}>
          <strong>{a.userName}</strong>
        </Link>{" "}
        a DM: <strong>{dm.label}</strong>
        {a.eventId && (
          <>
            {" "}
            for <EventLink a={a} />
          </>
        )}
      </div>
      <blockquote className="dm-text">{slackToPlain(dm.text)}</blockquote>
      <div className="muted small">
        <time dateTime={new Date(a.at).toISOString()}>{fmtDateTime(a.at)}</time>
        {!dm.ok && (
          <>
            {" "}
            <Badge tone="bad">Not delivered</Badge> <span className="mono">{dm.error}</span>
          </>
        )}
      </div>
    </div>
  );
}
