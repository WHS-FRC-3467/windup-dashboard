import { useState } from "react";
import { Link, useParams } from "react-router";
import type { CalendarEditOutcome, CancelEventResult, EventDetail, EventPerson, ReinstateEventResult, ResponsesOverrideResult, SlipFormDetail } from "../../../../../src/api/types";
import { api, driveUrl, errorMessage } from "../../../api";
import { Avatar, Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, useIsAdmin, useMe } from "../../../components";
import { fmtDateTime, fmtTime, fmtWhen, hoursCategoryLabel, relative } from "../../../format";
import { EventStatusBadges } from "./Events";

/** by_email on check-ins backfilled from Slack history (before Windup Attendance existed). */
const SLACK_IMPORT = "Slack history import";

/** Sentence about the Google Calendar edit for the flash message ("" when calendar edits are off). */
function calendarNote(c: CalendarEditOutcome, done: string): string {
  return c.state === "updated" ? ` ${done}` : c.state === "failed" ? ` Google Calendar couldn't be updated: ${c.error}` : "";
}

export function EventDetailPage() {
  const { id = "" } = useParams();
  const admin = useIsAdmin();
  const me = useMe();
  /** Mentors record manual check-ins and may undo only the ones they recorded. */
  const canUndo = (p: EventPerson) => admin || (p.checkin?.method === "manual" && !!me.email && p.checkin.byEmail?.toLowerCase() === me.email.toLowerCase());
  const { data: ev, error, loading, reload } = useApi<EventDetail>(`/api/events/${encodeURIComponent(id)}`);
  const flash = useFlash();
  // Every action in flight, by key: one action finishing must not re-enable the button of
  // another that is still running (a second "Repost" or "Cancel event" would message people again).
  const [busy, setBusyKeys] = useState<ReadonlySet<string>>(new Set());
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenNotify, setReopenNotify] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusyKeys((cur) => new Set(cur).add(key));
    try {
      const r = (await fn()) as { warning?: string; message?: string } | undefined;
      if (r && typeof r === "object" && r.warning) flash.show("warn", r.warning);
      else flash.show("good", (r && typeof r === "object" && r.message) || ok);
      reload();
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusyKeys((cur) => {
        const next = new Set(cur);
        next.delete(key);
        return next;
      });
    }
  }

  if (loading && !ev) return <Loading />;
  if (error && !ev) return <ErrorBox message={error} onRetry={reload} />;
  if (!ev) return null;

  const base = `/api/events/${encodeURIComponent(ev.id)}`;
  const groups: { key: string; title: string; people: EventPerson[] }[] = [
    { key: "attending", title: "Attending", people: ev.people.filter((p) => p.rsvp === "attending") },
    { key: "not_attending", title: "Not attending", people: ev.people.filter((p) => p.rsvp === "not_attending") },
    { key: "none", title: "No response", people: ev.people.filter((p) => p.rsvp === null) },
  ];
  const cancelled = ev.status === "cancelled";

  const publish = (repost: boolean) => {
    if (repost && !confirm("Post a fresh copy of this event in Slack? The old post will point to the new one.")) return;
    void act("publish", () => api(`${base}/publish`, { method: "POST", body: { repost } }), repost ? "Reposted in Slack." : "Posted in Slack.");
  };
  const checkIn = (p: EventPerson) =>
    act(`ci:${p.userId}`, () => api(`${base}/checkins`, { method: "POST", body: { userId: p.userId } }), `Checked in ${p.name}.`);
  const undoCheckIn = (p: EventPerson) => {
    if (!confirm(`Remove ${p.name}'s check-in?`)) return;
    void act(`ci:${p.userId}`, () => api(`${base}/checkins/${encodeURIComponent(p.userId)}`, { method: "DELETE" }), `Removed ${p.name}'s check-in.`);
  };
  /** Admins: still checked in, but this event gives them no hours. */
  const setNotProductive = (p: EventPerson, on: boolean) => {
    if (on && !confirm(`Mark ${p.name} Not Productive? They stay checked in, but this event gives them no hours.`)) return;
    void act(
      `ci:${p.userId}`,
      () => api(`${base}/checkins/${encodeURIComponent(p.userId)}/not-productive`, { method: "PUT", body: { notProductive: on } }),
      on ? `Marked ${p.name} Not Productive.` : `${p.name} is no longer marked Not Productive.`,
    );
  };
  const setSlip = (p: EventPerson, status: "verified" | "rejected", label: string) => {
    let note: string | undefined;
    if (status === "rejected") {
      const n = prompt(`Why is ${p.name}'s slip rejected? They'll be asked to upload a new one.`, "");
      if (n === null) return;
      note = n.trim() || undefined;
    }
    void act(`slip:${p.userId}`, () => api(`${base}/slips/${encodeURIComponent(p.userId)}`, { method: "PUT", body: { status, note } }), label);
  };
  const ended = ev.endAt <= Date.now();
  const setResponses = (action: "reopen" | "close" | "reset", notify = false) =>
    act(
      "responses",
      async () => {
        const r = await api<ResponsesOverrideResult>(`${base}/responses`, { method: "POST", body: { action, notify } });
        if (r.slackError) return { warning: `Saved, but the Slack post couldn't be updated: ${r.slackError}` };
        if (action === "reopen" && notify) {
          return {
            message:
              r.notified > 0
                ? `Responses reopened. A DM is on its way to ${r.notified} ${r.notified === 1 ? "person" : "people"} who hadn't answered (within a minute or two).`
                : ev.published
                  ? "Responses reopened. Everyone has already answered, so no DMs were sent."
                  : "Responses reopened. No DMs were sent because the event isn't posted in Slack yet.",
          };
        }
        return r;
      },
      action === "reopen"
        ? "Responses reopened."
        : action === "close"
          ? "Responses closed."
          : "Back to the normal schedule.",
    ).then(() => setReopenOpen(false));
  const cancelEvent = () =>
    act(
      "cancel",
      async () => {
        const r = await api<CancelEventResult>(`${base}/cancel`, { method: "POST", body: { reason: cancelReason.trim() || undefined } });
        const who = r.dmsSkipped
          ? "No DMs were sent because the event has already ended."
          : !r.published
            ? "No DMs were sent because it wasn't posted in Slack."
            : r.attending === 0
              ? "Nobody had said they'd attend, so no DMs were sent."
              : r.notified === r.attending
                ? `A DM is on its way to ${r.notified} ${r.notified === 1 ? "person" : "people"} who said they'd attend (within a minute or two).`
                : `Sent ${r.notified} of ${r.attending} DMs to people who said they'd attend; the rest failed.`;
        const cal = calendarNote(r.calendar, "Marked cancelled on Google Calendar.");
        if (r.slackError) return { warning: `Event cancelled, but the Slack post couldn't be updated: ${r.slackError}. ${who}${cal}` };
        if (r.notified < r.attending || r.calendar.state === "failed") return { warning: `Event cancelled. ${who}${cal}` };
        return { message: `Event cancelled. ${who}${cal}` };
      },
      "Event cancelled.",
    ).then(() => {
      setCancelOpen(false);
      setCancelReason("");
    });
  const reinstate = () => {
    const cal = ev.calendarEdits ? " The “❌ CANCELLED” mark is removed from Google Calendar." : "";
    if (!confirm(`Reinstate this event? Responses and check-ins open again on the normal schedule and the Slack post gets its buttons back.${cal} Nobody is DMed.`)) return;
    void act(
      "cancel",
      async () => {
        const r = await api<ReinstateEventResult>(`${base}/reinstate`, { method: "POST", body: {} });
        const cal = calendarNote(r.calendar, "Google Calendar was restored.");
        if (r.slackError) return { warning: `Event reinstated, but the Slack post couldn't be updated: ${r.slackError}.${cal}` };
        if (r.calendar.state === "failed") return { warning: `Event reinstated.${cal}` };
        return { message: `Event reinstated.${cal}` };
      },
      "Event reinstated.",
    );
  };
  const clearSlip = (p: EventPerson) => {
    if (!confirm(`Clear ${p.name}'s slip status? It will show as missing.`)) return;
    void act(`slip:${p.userId}`, () => api(`${base}/slips/${encodeURIComponent(p.userId)}`, { method: "DELETE" }), "Slip cleared.");
  };

  return (
    <>
      <p className="breadcrumb">
        <Link to="/attendance/events">← Events</Link>
      </p>
      <PageHeader title={ev.title}>
        <a className="btn btn-small" href={`/api/export/events/${encodeURIComponent(ev.id)}.csv`} download>
          Download CSV
        </a>
        {admin && !cancelled && (
          <>
            {ev.published ? (
              <button type="button" className="btn btn-small" disabled={busy.has("publish")} onClick={() => publish(true)}>
                Repost
              </button>
            ) : (
              <button type="button" className="btn btn-small btn-primary" disabled={busy.has("publish")} onClick={() => publish(false)}>
                Post now
              </button>
            )}
            {ev.checkinEnabled && (
              <Link className="btn btn-small btn-primary" to={`/attendance/events/${encodeURIComponent(ev.id)}/qr`}>
                Show check-in QR
              </Link>
            )}
            {!cancelOpen && (
              <button type="button" className="btn btn-small btn-danger-outline" onClick={() => setCancelOpen(true)}>
                Cancel event…
              </button>
            )}
          </>
        )}
        {admin && cancelled && ev.cancelledBy && (
          <button type="button" className="btn btn-small" disabled={busy.has("cancel")} onClick={reinstate}>
            Reinstate event
          </button>
        )}
      </PageHeader>
      {flash.node}

      {admin && !cancelled && cancelOpen && (
        <section className="card cancel-panel" aria-labelledby="cancel-title">
          <h2 id="cancel-title">Cancel this event?</h2>
          <ul className="small">
            <li>Responses and check-ins close, and permission slip reminders stop.</li>
            <li>
              {ev.published ? "The Slack post is marked cancelled and its buttons are removed." : "It won't be posted in Slack."}
              {ev.published && !ended && ` Everyone who said they'd attend (${ev.counts.attending}) gets a DM.`}
              {ev.published && ended && " Nobody is DMed because the event has already ended."}
            </li>
            <li>It no longer counts toward anyone's hours, check-ins or attendance rate. Check-ins are kept, so reinstating brings them back.</li>
            {ev.calendarEdits && <li>On Google Calendar it's renamed “❌ CANCELLED: {ev.title}” with the reason in the description. Guests aren't emailed.</li>}
            <li>Calendar sync won't bring it back. Use Reinstate event to undo.</li>
          </ul>
          <div className="field">
            <label htmlFor="cancel-reason">Reason (optional)</label>
            <input id="cancel-reason" type="text" value={cancelReason} maxLength={200} placeholder="e.g. Snow day" onChange={(e) => setCancelReason(e.target.value)} />
            <p className="hint">Shown on the Slack post and in the DMs.</p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-small btn-danger" disabled={busy.has("cancel")} onClick={() => void cancelEvent()}>
              {busy.has("cancel") ? "Cancelling…" : "Cancel event"}
            </button>
            <button type="button" className="btn btn-small" disabled={busy.has("cancel")} onClick={() => setCancelOpen(false)}>
              Keep event
            </button>
          </div>
        </section>
      )}

      <section className="card event-header" aria-label="Event details">
        <dl className="facts">
          <div>
            <dt>When</dt>
            <dd>{fmtWhen(ev.startAt, ev.endAt, ev.allDay)}</dd>
          </div>
          {ev.location && (
            <div>
              <dt>Where</dt>
              <dd>{ev.location}</dd>
            </div>
          )}
          <div>
            <dt>Type</dt>
            <dd>{ev.typeName}</dd>
          </div>
          <div>
            <dt>Hours</dt>
            <dd>
              {ev.hoursCategory === null
                ? "Not counted"
                : ev.hoursCategory === "core"
                  ? "Core hours, counts toward attendance"
                  : `${hoursCategoryLabel(ev.hoursCategory)}, optional (never counts against attendance)`}
            </dd>
          </div>
          <div>
            <dt>Channel</dt>
            <dd>{ev.channelId ? <code>{ev.channelId}</code> : "—"}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <EventStatusBadges e={ev} />
              {cancelled ? (
                <span className="muted small">
                  {" "}
                  {ev.cancelledBy ? <>by {ev.cancelledBy}{ev.cancelledAt !== null && <> · {fmtDateTime(ev.cancelledAt)}</>}</> : "on Google Calendar"}
                </span>
              ) : (
                ev.published && ev.publishedAt && <span className="muted small"> posted {fmtDateTime(ev.publishedAt)}</span>
              )}
            </dd>
          </div>
          {(ev.lockAt !== null || ev.responsesOverride) && (
            <div>
              <dt>Responses close</dt>
              <dd>
                {ev.lockAt !== null ? (
                  <>
                    {fmtDateTime(ev.lockAt)} <span className="muted small">({relative(ev.lockAt)})</span>
                  </>
                ) : (
                  <span className="muted">At the event start</span>
                )}
                {ev.responsesOverride && (
                  <div className="small">
                    {ev.responsesOverride.state === "open" ? "🔓 Reopened" : "🔒 Closed early"}
                    {ev.responsesOverride.by && <> by {ev.responsesOverride.by}</>}
                    {ev.responsesOverride.at && <> · {fmtDateTime(ev.responsesOverride.at)}</>}
                    {ev.responsesOverride.state === "open" && (
                      <span className="muted">
                        {" "}
                        · open until the event {ev.responsesOverride.at !== null && ev.responsesOverride.at >= ev.startAt ? "ends" : "starts"}
                      </span>
                    )}
                  </div>
                )}
              </dd>
            </div>
          )}
          {admin && !cancelled && !ended && (
            <div>
              <dt>Responses</dt>
              <dd>
                {ev.locked ? (
                  reopenOpen ? (
                    <div className="reopen-panel">
                      <label className="checkbox">
                        <input type="checkbox" checked={reopenNotify} onChange={(e) => setReopenNotify(e.target.checked)} /> Notify people who haven't answered
                      </label>
                      <div className="btn-row">
                        <button type="button" className="btn btn-small btn-primary" disabled={busy.has("responses")} onClick={() => void setResponses("reopen", reopenNotify)}>
                          Reopen responses
                        </button>
                        <button type="button" className="btn btn-small" onClick={() => setReopenOpen(false)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <Badge tone="warn">Closed</Badge>{" "}
                      <button type="button" className="btn btn-small" onClick={() => setReopenOpen(true)}>
                        Reopen responses…
                      </button>
                      {ev.responsesOverride?.state === "closed" && (
                        <button type="button" className="btn btn-small" disabled={busy.has("responses")} onClick={() => void setResponses("reset")}>
                          Undo early close
                        </button>
                      )}
                    </>
                  )
                ) : (
                  <>
                    <Badge tone="good">{ev.reopened ? "Reopened" : "Open"}</Badge>{" "}
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={busy.has("responses")}
                      onClick={() => {
                        if (confirm("Stop accepting responses for this event now?")) void setResponses("close");
                      }}
                    >
                      Close responses
                    </button>
                  </>
                )}
              </dd>
            </div>
          )}
          {ev.checkinEnabled && ev.window && (
            <div>
              <dt>Check-in window</dt>
              <dd>
                {ev.allDay ? (
                  <>
                    {fmtDateTime(ev.window.opensAt)} – {fmtDateTime(ev.window.closesAt)}
                  </>
                ) : (
                  <>
                    {fmtTime(ev.window.opensAt)} – {fmtTime(ev.window.closesAt)}{" "}
                    <span className="muted small">(late after {fmtTime(ev.window.lateAfter)})</span>
                  </>
                )}
              </dd>
            </div>
          )}
          {ev.slipRequired && ev.slipDeadline !== null && (
            <div>
              <dt>Permission slips due</dt>
              <dd>{fmtDateTime(ev.slipDeadline)}</dd>
            </div>
          )}
        </dl>
        {ev.changeNote && <p className="note">{ev.changeNote}</p>}
        {ev.htmlLink && (
          <p className="small">
            <a href={ev.htmlLink} target="_blank" rel="noreferrer">
              Open in Google Calendar ↗
            </a>
          </p>
        )}
        <div className="stat-row" aria-label="Totals">
          <Stat label="Attending" value={ev.counts.attending} />
          <Stat label="Not attending" value={ev.counts.notAttending} />
          <Stat label="No response" value={ev.counts.noResponse} />
          <Stat label="Checked in" value={ev.counts.checkedIn} />
          {ev.counts.slipsMissing !== null && <Stat label="Slips missing" value={ev.counts.slipsMissing} />}
        </div>
      </section>

      {ev.slipForm && <SlipFormCard ev={ev} form={ev.slipForm} base={base} admin={admin && !cancelled} onSaved={reload} />}

      {groups.map((g) => (
        <section key={g.key} className="people-group" aria-labelledby={`grp-${g.key}`}>
          <h2 id={`grp-${g.key}`}>
            {g.title} <span className="count">{g.people.length}</span>
          </h2>
          {g.people.length === 0 ? (
            <p className="muted small">Nobody.</p>
          ) : (
            <div className="table-wrap">
              <table className="table table-stack">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Responded</th>
                    <th scope="col">Check-in</th>
                    <th scope="col">Productivity</th>
                    {ev.slipRequired && <th scope="col">Permission slip</th>}
                  </tr>
                </thead>
                <tbody>
                  {g.people.map((p) => (
                    <PersonRow
                      key={p.userId}
                      ev={ev}
                      p={p}
                      admin={admin}
                      canCheckIn={me.kind === "staff"}
                      canUndo={canUndo(p)}
                      busy={busy.has(`ci:${p.userId}`) || busy.has(`slip:${p.userId}`)}
                      onCheckIn={() => checkIn(p)}
                      onUndo={() => undoCheckIn(p)}
                      onNotProductive={(on) => setNotProductive(p, on)}
                      onSlip={(s, label) => setSlip(p, s, label)}
                      onClearSlip={() => clearSlip(p)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ))}
    </>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="stat">
      <div className="stat-value">{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function PersonRow(props: {
  ev: EventDetail;
  p: EventPerson;
  admin: boolean;
  canCheckIn: boolean;
  canUndo: boolean;
  busy: boolean;
  onCheckIn: () => void;
  onUndo: () => void;
  onNotProductive: (on: boolean) => void;
  onSlip: (s: "verified" | "rejected", label: string) => void;
  onClearSlip: () => void;
}) {
  const { ev, p, admin, canCheckIn, canUndo, busy } = props;
  const np = p.checkin?.notProductive ?? null;
  const cancelled = ev.status === "cancelled";
  return (
    <tr>
      <td className="stack-title" data-label="Name">
        <span className="person">
          <Avatar src={p.avatar} name={p.name} />
          <span>
            <Link to={`/attendance/people/${encodeURIComponent(p.userId)}`}>{p.name}</Link>
            {p.usergroups.length > 0 && <span className="muted small block">{p.usergroups.map((g) => `@${g}`).join(" ")}</span>}
            {!p.expected && p.rsvp === null && <span className="muted small block">not on the roster</span>}
          </span>
        </span>
      </td>
      <td data-label="Responded">
        {p.respondedAt ? fmtDateTime(p.respondedAt) : <span className="muted">—</span>}
        {p.changes > 1 && (
          <Link className="small block" to={`/attendance/activity?event=${encodeURIComponent(ev.id)}&user=${encodeURIComponent(p.userId)}`}>
            changed {p.changes - 1} time{p.changes - 1 === 1 ? "" : "s"}
          </Link>
        )}
      </td>
      <td data-label="Check-in">
        {p.checkin ? (
          <span className="badges">
            <Badge tone="good" title={p.checkin.byEmail && p.checkin.byEmail !== SLACK_IMPORT ? `Manual check-in by ${p.checkin.byEmail}` : undefined}>
              ✔ {fmtTime(p.checkin.at)}
            </Badge>
            {p.checkin.late && <Badge tone="warn">Late</Badge>}
            {p.checkin.byEmail === SLACK_IMPORT ? (
              <Badge title="Backfilled from Slack reactions and sign-in sheets from before Windup Attendance">Imported from Slack</Badge>
            ) : (
              p.checkin.method === "manual" && <Badge>Manual</Badge>
            )}
            {canUndo && (
              <button type="button" className="btn-link small" disabled={busy} onClick={props.onUndo} aria-label={`Undo ${p.name}'s check-in`}>
                Undo
              </button>
            )}
          </span>
        ) : canCheckIn && !cancelled ? (
          <button type="button" className="btn btn-small" disabled={busy} onClick={props.onCheckIn} aria-label={`Check in ${p.name}`}>
            Check in
          </button>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td data-label="Productivity">
        {np ? (
          <span className="badges">
            <Badge tone="bad" title={`No hours for this event${np.by ? `. Marked by ${np.by}` : ""}${np.at ? ` · ${fmtDateTime(np.at)}` : ""}`}>
              Not productive
            </Badge>
            {admin && (
              <button type="button" className="btn btn-small" disabled={busy} onClick={() => props.onNotProductive(false)} aria-label={`Undo Not Productive for ${p.name}`}>
                Undo
              </button>
            )}
          </span>
        ) : p.checkin && admin ? (
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => props.onNotProductive(true)} aria-label={`Mark ${p.name} Not Productive`}>
            Not productive
          </button>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      {ev.slipRequired && (
        <td data-label="Permission slip">
          <SlipCell {...props} />
        </td>
      )}
    </tr>
  );
}

function SlipCell({ ev, p, admin, busy, onSlip, onClearSlip }: Parameters<typeof PersonRow>[0]) {
  const s = p.slip;
  if (!s && !p.slipNeeded) {
    // Mentors, parents etc. who RSVP: tracked, but no permission slip is asked of them.
    return (
      <span className="muted small" title="Not in the event's student user groups, so no permission slip is required">
        Not needed
      </span>
    );
  }
  const tone =!s ? (p.rsvp === "attending" ? "bad" : "neutral") : s.status === "verified" ? "good" : s.status === "submitted" ? "info" : "bad";
  const label = !s ? "Missing" : s.status === "verified" ? "Verified" : s.status === "submitted" ? "Submitted" : "Rejected";
  const files = s?.fileIds ?? [];
  return (
    <div className="slip-cell">
      <div className="slip-status">
        <Badge tone={tone}>{label}</Badge>
        {s && s.status === "verified" && files.length === 0 && <span className="muted small">paper copy</span>}
      </div>
      {files.length > 0 && (
        <div className="slip-files small">
          {files.map((f, i) => (
            <a key={f} href={driveUrl(f)} target="_blank" rel="noreferrer">
              {files.length > 1 ? `Photo ${i + 1}` : "View photo"} ↗
            </a>
          ))}
        </div>
      )}
      {s?.note && <div className="muted small">“{s.note}”</div>}
      {p.slipNeeded && s?.status !== "verified" && ev.slipForm && (
        <div className="small">
          <a href={`/api/events/${encodeURIComponent(ev.id)}/slip-form?user=${encodeURIComponent(p.userId)}`} target="_blank" rel="noreferrer">
            Print their form ↗
          </a>
        </div>
      )}
      {admin && (
        <div className="slip-actions">
          {!s && (
            <button type="button" className="btn btn-xs" disabled={busy} onClick={() => onSlip("verified", "Paper slip marked received.")}>
              Paper slip received
            </button>
          )}
          {s?.status === "submitted" && (
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={busy}
              onClick={() => onSlip("verified", `Slip verified. ${p.name} was sent a DM.`)}
            >
              Verify
            </button>
          )}
          {s && s.status !== "rejected" && (
            <button type="button" className="btn btn-xs btn-danger-outline" disabled={busy} onClick={() => onSlip("rejected", "Slip rejected; the student was asked for a new one.")}>
              Reject
            </button>
          )}
          {s && (
            <button type="button" className="btn btn-xs btn-ghost" disabled={busy} onClick={onClearSlip} title="Remove the status so it shows as missing">
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The pre-filled permission form: what it says, a download, and (admins) their own wording for the
 * description box. Signed copies still come back through the slip prompt and are counted above.
 */
function SlipFormCard({ ev, form, base, admin, onSaved }: { ev: EventDetail; form: SlipFormDetail; base: string; admin: boolean; onSaved: () => void }) {
  const flash = useFlash();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(form.description);
  const [saving, setSaving] = useState(false);
  const missing = ev.counts.slipsMissing;

  async function save(value: string | null) {
    setSaving(true);
    try {
      await api(`${base}/slip-form`, { method: "PUT", body: { text: value } });
      flash.show("good", value ? "Form wording saved. New downloads use it." : "The form is back to the automatic wording.");
      setEditing(false);
      onSaved();
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card slip-form-card" aria-labelledby="slip-form-title">
      <h2 id="slip-form-title">Permission form</h2>
      <p className="small muted">
        The {form.title}, filled in for this event. Each student's Slack prompt links to a copy with their name on it; signed copies they upload show
        in the Permission slip column{missing !== null ? ` (${missing} attending ${missing === 1 ? "student is" : "students are"} still missing one)` : ""}.
      </p>
      <dl className="facts slip-form-facts">
        <div>
          <dt>Event</dt>
          <dd>{form.eventLine}</dd>
        </div>
        <div>
          <dt>Description{form.custom ? " (edited)" : ""}</dt>
          <dd className="slip-form-text">{form.description}</dd>
        </div>
      </dl>
      {editing ? (
        <div className="field">
          <label htmlFor="slip-form-text">Description and transportation</label>
          <textarea id="slip-form-text" rows={7} maxLength={600} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="btn-row">
            <button type="button" className="btn btn-primary btn-small" disabled={saving || !text.trim()} onClick={() => void save(text)}>
              {saving ? "Saving…" : "Save wording"}
            </button>
            <button type="button" className="btn btn-small" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="btn-row">
          <a className="btn btn-small" href={`${base}/slip-form`} target="_blank" rel="noreferrer">
            Download form (PDF) ↗
          </a>
          {admin && (
            <button
              type="button"
              className="btn btn-small"
              onClick={() => {
                setText(form.description);
                setEditing(true);
              }}
            >
              Edit wording
            </button>
          )}
          {admin && form.custom && (
            <button
              type="button"
              className="btn btn-small btn-ghost"
              disabled={saving}
              onClick={() => {
                if (confirm(`Go back to the automatic wording?\n\n${form.automatic}`)) void save(null);
              }}
            >
              Use automatic wording
            </button>
          )}
        </div>
      )}
    </section>
  );
}
