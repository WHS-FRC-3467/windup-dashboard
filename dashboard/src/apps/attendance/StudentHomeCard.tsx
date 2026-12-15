import { Link } from "react-router";
import type { StudentOverview } from "../../../../src/api/types";
import { Loading, useApi } from "../../components";
import { fmtWhen } from "../../format";
import { ProgressCard } from "./ProgressCard";

/** Student home tile: my next events and whether I've answered. */
export function AttendanceStudentHomeCard() {
  const { data, error, loading } = useApi<StudentOverview>("/api/student/overview");
  if (loading) return <Loading />;
  if (error) return <p className="muted small">Couldn't load your events: {error}</p>;
  const next = (data?.upcoming ?? []).filter((e) => e.status === "scheduled").slice(0, 3);
  return (
    <>
      <p className="small">
        <strong>{(data?.stats.hours ?? 0).toFixed(1)}</strong> hours so far
        {data && (data.stats.bonusHours > 0 || data.stats.volunteerHours > 0) && (
          <span className="muted">
            {" "}
            (incl. {[data.stats.bonusHours > 0 && `${data.stats.bonusHours.toFixed(1)} bonus`, data.stats.volunteerHours > 0 && `${data.stats.volunteerHours.toFixed(1)} volunteer`].filter(Boolean).join(", ")})
          </span>
        )}
      </p>
      {data?.progress && (
        <details className="prog-details">
          <summary className="small">
            Membership {data.progress.membership.met}/{data.progress.membership.total}
            {data.progress.varsity && ` · Varsity letter ${data.progress.varsity.met}/${data.progress.varsity.total}`}
          </summary>
          <ProgressCard progress={data.progress} student />
        </details>
      )}
      {next.length === 0 ? (
        <p className="muted small">No upcoming events posted yet.</p>
      ) : (
        <ul className="home-list">
          {next.map((e) => (
            <li key={e.id}>
              <Link to="/attendance/my">{e.title}</Link>
              <span className="muted small block">{fmtWhen(e.startAt, e.endAt, e.allDay)}</span>
              <span className="small block">
                {e.rsvp === "attending" ? "✅ You're going" : e.rsvp === "not_attending" ? "❌ You can't make it" : "⏳ You haven't answered"}
                {e.rsvp === "attending" && e.slip.required && e.slip.status !== "verified" ? " · slip not approved yet" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
