import { Link, useParams } from "react-router";
import type { PersonDetail } from "../../../../../src/api/types";
import { driveUrl } from "../../../api";
import { Avatar, Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen, hoursCategoryLabel, hrs, pct } from "../../../format";

export function PersonPage() {
  const { userId = "" } = useParams();
  const { data, error, loading, reload } = useApi<PersonDetail>(`/api/people/${encodeURIComponent(userId)}`);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  const { stats: s, timeline } = data;

  return (
    <>
      <p className="breadcrumb">
        <Link to="/attendance/people">← People</Link>
      </p>
      <PageHeader
        title={
          <span className="person">
            <Avatar src={s.avatar} name={s.name} />
            {s.name}
          </span>
        }
      >
        <Link className="btn btn-small" to={`/attendance/activity?user=${encodeURIComponent(s.userId)}`}>
          View activity
        </Link>
      </PageHeader>
      {s.usergroups.length > 0 && <p className="muted">{s.usergroups.map((g) => `@${g}`).join(" ")}</p>}
      <div className="stat-row card">
        <Stat label="Hours" value={hrs(s.hours)} />
        <Stat label="Core hours" value={hrs(s.coreHours)} />
        <Stat label="Bonus hours" value={hrs(s.bonusHours)} />
        <Stat label="Volunteer hours" value={hrs(s.volunteerHours)} />
        <Stat label="Attendance" value={pct(s.attendanceRate)} hint={`${s.attendedEligible} of ${s.eligibleEvents}`} />
        <Stat label="Check-ins" value={String(s.checkins)} />
        <Stat label="Not productive" value={String(s.notProductive)} />
        <Stat label="Responses" value={String(s.responses)} />
        <Stat label="Said attending" value={String(s.attending)} />
      </div>

      <h2>Timeline</h2>
      {timeline.length === 0 ? (
        <div className="empty">No events yet.</div>
      ) : (
        <div className="table-wrap">
          <table className="table table-stack">
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">RSVP</th>
                <th scope="col">Check-in</th>
                <th scope="col">Slip</th>
                <th scope="col" className="num">
                  Hours
                </th>
              </tr>
            </thead>
            <tbody>
              {timeline.map((t) => (
                <tr key={t.eventId} className={t.status === "cancelled" ? "row-cancelled" : undefined}>
                  <td className="stack-title" data-label="Event">
                    <Link to={`/attendance/events/${encodeURIComponent(t.eventId)}`}>{t.title}</Link>
                    <span className="muted small block">
                      {fmtWhen(t.startAt, t.endAt, t.allDay)} · {t.typeName}
                      {t.hoursCategory && t.hoursCategory !== "core" && ` · ${hoursCategoryLabel(t.hoursCategory)}`}
                      {t.status === "cancelled" && " · cancelled"}
                    </span>
                  </td>
                  <td data-label="RSVP">
                    {t.rsvp === "attending" ? (
                      <Badge tone="good">Attending</Badge>
                    ) : t.rsvp === "not_attending" ? (
                      <Badge tone="bad">Not attending</Badge>
                    ) : (
                      <span className="muted">{t.expected ? "No response" : "—"}</span>
                    )}
                    {t.respondedAt && <span className="muted small block">{fmtDateTime(t.respondedAt)}</span>}
                    {t.changes > 1 && (
                      <Link className="small block" to={`/attendance/activity?event=${encodeURIComponent(t.eventId)}&user=${encodeURIComponent(s.userId)}`}>
                        changed {t.changes - 1}×
                      </Link>
                    )}
                  </td>
                  <td data-label="Check-in">
                    {t.checkin ? (
                      <span className="badges">
                        <Badge tone="good">✔ {fmtTime(t.checkin.at)}</Badge>
                        {t.checkin.late && <Badge tone="warn">Late</Badge>}
                        {t.checkin.method === "manual" && <Badge>Manual</Badge>}
                        {t.checkin.notProductive && (
                          <Badge tone="bad" title="No hours for this event">
                            Not productive
                          </Badge>
                        )}
                      </span>
                    ) : t.eligible ? (
                      <Badge tone="bad">Missed</Badge>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td data-label="Slip">
                    {!t.slipRequired ? (
                      <span className="muted">—</span>
                    ) : t.slip ? (
                      <span className="badges">
                        <Badge tone={t.slip.status === "verified" ? "good" : t.slip.status === "submitted" ? "info" : "bad"}>{t.slip.status}</Badge>
                        {t.slip.fileIds.map((f, i) => (
                          <a key={f} className="small" href={driveUrl(f)} target="_blank" rel="noreferrer">
                            file {i + 1} ↗
                          </a>
                        ))}
                      </span>
                    ) : t.rsvp === "attending" ? (
                      <Badge tone="bad">Missing</Badge>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td data-label="Hours" className="num">
                    {t.hours ? hrs(t.hours) : ""}
                    {t.hours && t.hoursCategory && t.hoursCategory !== "core" ? <span className="muted small block">{t.hoursCategory}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">
        {label}
        {hint && <span className="muted"> ({hint})</span>}
      </div>
    </div>
  );
}
