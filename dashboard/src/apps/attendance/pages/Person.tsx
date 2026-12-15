import { useState } from "react";
import { Link, useParams } from "react-router";
import type { PersonDetail } from "../../../../../src/api/types";
import { api, driveUrl, errorMessage } from "../../../api";
import { Avatar, Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, useIsAdmin } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen, hoursCategoryLabel, hrs, pct } from "../../../format";
import { ProgressCard } from "../ProgressCard";

export function PersonPage() {
  const { userId = "" } = useParams();
  const { data, error, loading, reload } = useApi<PersonDetail>(`/api/people/${encodeURIComponent(userId)}`);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  const { stats: s, timeline, progress, reviewNotes } = data;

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

      <h2>Membership and varsity letter</h2>
      <section className="card">
        <ProgressCard progress={progress} />
        <ProgressAdmin data={data} onChanged={reload} />
      </section>

      {reviewNotes.length > 0 && (
        <>
          <h2>Roster review notes</h2>
          <section className="card">
            <ul className="feed">
              {reviewNotes.map((n) => (
                <li key={n.month} className="feed-item">
                  <strong>{monthName(n.month)}</strong>
                  <p className="feed-text">{n.note}</p>
                  <span className="muted small">
                    {fmtDateTime(n.updatedAt)} · {n.updatedBy}
                  </span>
                </li>
              ))}
            </ul>
            <p className="small">
              <Link to="/attendance/review">Open the roster review</Link> to add or change a note.
            </p>
          </section>
        </>
      )}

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

const monthName = (key: string) => {
  const [y, m] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
};

/** Admins: tick this season's leadership role, and seasons on the team before Windup kept records. */
function ProgressAdmin({ data, onChanged }: { data: PersonDetail; onChanged: () => void }) {
  const admin = useIsAdmin();
  const lead = data.progress.varsity?.requirements.find((r) => r.id === "leadership");
  const [note, setNote] = useState(lead?.hint ?? "");
  const [prior, setPrior] = useState(String(data.priorSeasons));
  const [busy, setBusy] = useState(false);
  const flash = useFlash();
  if (!admin || !data.progress.varsity) return null;
  const run = async (path: string, body: unknown, ok: string) => {
    setBusy(true);
    try {
      await api(path, { method: "PUT", body });
      flash.show("good", ok);
      onChanged();
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const base = `/api/people/${encodeURIComponent(data.stats.userId)}`;
  return (
    <div className="prog-admin">
      {flash.node}
      {lead && (
        <>
          <label className="inline-field">
            <span>Leadership role or project ({data.progress.label})</span>
            <input type="text" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Build captain" />
          </label>
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => run(`${base}/leadership`, { season: data.progress.season, done: true, note }, "Leadership marked.")}>
            {lead.done ? "Update" : "Mark leadership"}
          </button>
          {lead.done && (
            <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => run(`${base}/leadership`, { season: data.progress.season, done: false }, "Leadership cleared.")}>
              Clear
            </button>
          )}
        </>
      )}
      <label className="inline-field">
        <span>Seasons before Windup</span>
        <input type="number" min={0} max={8} value={prior} onChange={(e) => setPrior(e.target.value)} style={{ width: "5em" }} />
      </label>
      <button
        type="button"
        className="btn btn-small"
        disabled={busy || prior === String(data.priorSeasons) || !/^[0-8]$/.test(prior)}
        onClick={() => run(`${base}/prior-seasons`, { seasons: Number(prior) }, "Seasons saved.")}
      >
        Save seasons
      </button>
    </div>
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
