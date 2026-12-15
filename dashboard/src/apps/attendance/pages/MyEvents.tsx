import { useState } from "react";
import type { Rsvp, StudentEvent, StudentOverview, StudentRsvpResult } from "../../../../../src/api/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, type Tone } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen } from "../../../format";
import { ProgressCard } from "../ProgressCard";

/** Students: my upcoming events (answer from here), permission slips, check-ins and hours. */
export function MyEventsPage() {
  const { data, error, loading, reload } = useApi<StudentOverview>("/api/student/overview");
  const flash = useFlash();
  const [events, setEvents] = useState<Record<string, StudentEvent>>({});

  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  const upcoming = data.upcoming.map((e) => events[e.id] ?? e);
  const s = data.stats;

  const onAnswered = (ev: StudentEvent | null, result: StudentRsvpResult["result"]) => {
    if (ev) setEvents((m) => ({ ...m, [ev.id]: ev }));
    if (result === "locked") flash.show("warn", "Answers for this event are closed. Talk to a mentor if your plans changed.");
    else if (result === "cancelled") flash.show("warn", "This event was cancelled.");
    else if (result === "not_found") flash.show("bad", "This event no longer exists.");
    else flash.show("good", ev?.rsvp === "attending" ? `You're going to ${ev.title}.` : `Got it: you can't make ${ev?.title ?? "it"}.`);
  };

  return (
    <>
      <PageHeader title="My events" />
      {flash.node}
      <div className="stat-row" role="list" aria-label="My totals">
        <Stat label="Hours" value={s.hours.toFixed(1)} hint={hoursSplit(s)} />
        <Stat label="Check-ins" value={String(s.checkins)} />
        <Stat
          label="Attendance"
          value={s.attendanceRate === null ? "—" : `${Math.round(s.attendanceRate * 100)}%`}
          hint={s.eligibleEvents ? `${s.attendedEligible} of ${s.eligibleEvents} core events` : undefined}
        />
      </div>

      <h2>Coming up</h2>
      {upcoming.length === 0 ? (
        <p className="muted">No events have been posted for the next few months.</p>
      ) : (
        <div className="my-events">
          {upcoming.map((e) => (
            <EventCard key={e.id} ev={e} onAnswered={onAnswered} />
          ))}
        </div>
      )}

      {data.progress && (
        <>
          <h2>Membership and varsity letter</h2>
          <section className="card">
            <ProgressCard progress={data.progress} student />
          </section>
        </>
      )}

      {data.past.length > 0 && (
        <>
          <h2>Recent</h2>
          <ul className="my-past">
            {data.past.map((e) => (
              <li key={e.id}>
                <span>
                  <strong>{e.title}</strong>
                  <span className="muted small block">{fmtWhen(e.startAt, e.endAt, e.allDay)}</span>
                </span>
                {e.checkin ? (
                  <Badge tone={e.checkin.late ? "warn" : "good"}>{e.checkin.late ? "Checked in late" : "Checked in"}</Badge>
                ) : e.rsvp === "attending" ? (
                  <Badge tone="neutral">No check-in</Badge>
                ) : (
                  <Badge tone="neutral">{e.rsvp === "not_attending" ? "Couldn't make it" : "No answer"}</Badge>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** "12 core · 3 bonus · 4 volunteer", leaving out the parts that are 0; undefined when it's all core. */
function hoursSplit(s: StudentOverview["stats"]): string | undefined {
  if (!s.bonusHours && !s.volunteerHours) return undefined;
  const parts = [`${s.coreHours.toFixed(1)} core`];
  if (s.bonusHours) parts.push(`${s.bonusHours.toFixed(1)} bonus`);
  if (s.volunteerHours) parts.push(`${s.volunteerHours.toFixed(1)} volunteer`);
  return parts.join(" · ");
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat" role="listitem">
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

function slipBadge(ev: StudentEvent): { tone: Tone; text: string } | null {
  if (!ev.slip.required || ev.rsvp !== "attending") return null;
  switch (ev.slip.status) {
    case "verified":
      return { tone: "good", text: "Permission slip approved" };
    case "submitted":
      return { tone: "info", text: "Permission slip sent, waiting for approval" };
    case "rejected":
      return { tone: "bad", text: "Permission slip needs to be redone" };
    default:
      return { tone: "warn", text: ev.slip.deadline ? `Permission slip due ${fmtDateTime(ev.slip.deadline)}` : "Permission slip needed" };
  }
}

function EventCard({ ev, onAnswered }: { ev: StudentEvent; onAnswered: (ev: StudentEvent | null, r: StudentRsvpResult["result"]) => void }) {
  const [busy, setBusy] = useState<Rsvp | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const cancelled = ev.status === "cancelled";
  const answer = async (status: Rsvp) => {
    setBusy(status);
    setErr(null);
    try {
      const r = await api<StudentRsvpResult>(`/api/student/events/${encodeURIComponent(ev.id)}/rsvp`, { method: "POST", body: { status } });
      onAnswered(r.event, r.result);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const slip = slipBadge(ev);
  return (
    <section className={`card my-event${cancelled ? " row-cancelled" : ""}`} aria-labelledby={`my-${ev.id}`}>
      <h3 id={`my-${ev.id}`}>
        {ev.emoji ? `${ev.emoji} ` : ""}
        {ev.title}
      </h3>
      <p className="muted small">
        {fmtWhen(ev.startAt, ev.endAt, ev.allDay)}
        {ev.location ? ` · ${ev.location}` : ""}
      </p>
      {ev.changeNote && !cancelled && <p className="small">ℹ️ {ev.changeNote}</p>}
      <div className="badges">
        {cancelled && <Badge tone="bad">Cancelled</Badge>}
        {ev.rsvp === "attending" && <Badge tone="good">I'm going</Badge>}
        {ev.rsvp === "not_attending" && <Badge tone="neutral">Can't make it</Badge>}
        {!ev.rsvp && !cancelled && <Badge tone="warn">No answer yet</Badge>}
        {slip && <Badge tone={slip.tone}>{slip.text}</Badge>}
        {ev.checkin && <Badge tone="good">Checked in {fmtTime(ev.checkin.at)}</Badge>}
        {ev.hoursCategory === "bonus" && (
          <Badge tone="info" title="Optional: the hours count as extra, and missing it never counts against you">
            ⭐ Bonus hours, optional
          </Badge>
        )}
        {ev.hoursCategory === "volunteer" && (
          <Badge tone="info" title="Optional: the hours count toward your volunteer hours, and missing it never counts against you">
            🤝 Volunteer hours, optional
          </Badge>
        )}
      </div>
      {!cancelled &&
        (ev.locked ? (
          <p className="muted small">Answers are closed{ev.lockAt ? ` (closed ${fmtDateTime(ev.lockAt)})` : ""}.</p>
        ) : (
          <div className="row-gap my-event-actions">
            <button
              type="button"
              className={`btn btn-small${ev.rsvp === "attending" ? " btn-primary" : ""}`}
              aria-pressed={ev.rsvp === "attending"}
              disabled={!!busy}
              onClick={() => answer("attending")}
            >
              {busy === "attending" ? "Saving…" : "I will attend"}
            </button>
            <button
              type="button"
              className={`btn btn-small${ev.rsvp === "not_attending" ? " btn-primary" : ""}`}
              aria-pressed={ev.rsvp === "not_attending"}
              disabled={!!busy}
              onClick={() => answer("not_attending")}
            >
              {busy === "not_attending" ? "Saving…" : "I will not make it"}
            </button>
            {ev.lockAt && <span className="muted small">Answer by {fmtDateTime(ev.lockAt)}</span>}
          </div>
        ))}
      {slip && ev.slip.status !== "verified" && ev.slip.status !== "submitted" && (
        <p className="small muted">
          {ev.slip.formUrl && (
            <>
              <a href={ev.slip.formUrl} target="_blank" rel="noreferrer">
                Download the permission form
              </a>{" "}
              (already filled in for this event), have a parent sign it, then upload{" "}
            </>
          )}
          {ev.slip.formUrl ? "it" : "Upload your slip"} from the Slack message the bot sent you.
        </p>
      )}
      {err && (
        <p className="alert alert-error" role="alert">
          {err}
        </p>
      )}
    </section>
  );
}
