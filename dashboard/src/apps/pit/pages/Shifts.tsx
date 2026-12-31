import { useMemo, useState, type FormEvent } from "react";
import type { PitPerson, PitShift, ShiftInput } from "../../../../../src/apps/pit/types";
import { api, errorMessage } from "../../../api";
import { Avatar, ErrorBox, Loading, PageHeader, useApi, useFlash, useIsAdmin } from "../../../components";
import { dayStart, fmtDate, isoDay } from "../../../format";
import { byDay, clock, shiftTimes, timeRange } from "../logic";

const DAY = 86_400_000;

/** Who is on pit shift, by day. Admins add and change shifts here; the pit TV shows them. */
export function PitShiftsPage() {
  const admin = useIsAdmin();
  const [from] = useState(() => dayStart(isoDay(Date.now())));
  const shifts = useApi<PitShift[]>(`/api/pit/shifts?from=${from}&to=${from + 99 * DAY}`);
  const people = useApi<PitPerson[]>(admin ? "/api/pit/people" : null);
  const [editing, setEditing] = useState<PitShift | null>(null);
  const flash = useFlash();

  if (shifts.loading && !shifts.data) return <Loading />;
  if (!shifts.data) return <ErrorBox message={shifts.error ?? "Couldn't load the shifts."} onRetry={shifts.reload} />;

  const saved = (text: string) => {
    flash.show("good", text);
    setEditing(null);
    shifts.reload();
  };
  const remove = async (s: PitShift) => {
    if (!confirm(`Delete the ${fmtDate(s.startAt)}, ${timeRange(s)} shift?`)) return;
    try {
      await api(`/api/pit/shifts/${encodeURIComponent(s.id)}`, { method: "DELETE" });
      saved("Shift deleted.");
    } catch (e) {
      flash.show("bad", errorMessage(e));
    }
  };
  return (
    <>
      <PageHeader title="Pit shifts" />
      {flash.node}
      {shifts.error && <ErrorBox message={shifts.error} onRetry={shifts.reload} />}
      {admin &&
        (people.error ? (
          <ErrorBox message={people.error} onRetry={people.reload} />
        ) : people.data ? (
          // A new key per shift, so the form starts from that shift's times and people.
          <ShiftForm key={editing?.id ?? "new"} shift={editing} last={shifts.data.at(-1)} people={people.data} onSaved={saved} onCancel={() => setEditing(null)} onError={(m) => flash.show("bad", m)} />
        ) : (
          <Loading />
        ))}
      {!shifts.data.length && <p className="muted">No shifts coming up.</p>}
      {byDay(shifts.data).map((d) => (
        <section key={d.day} className="card" aria-labelledby={`day-${d.day}`}>
          <h2 id={`day-${d.day}`}>{d.label}</h2>
          <div className="table-wrap">
            <table className="table table-stack">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Shift</th>
                  <th>People</th>
                  {admin && <th aria-label="Actions" />}
                </tr>
              </thead>
              <tbody>
                {d.shifts.map((s) => (
                  <tr key={s.id}>
                    <td className="stack-title">{timeRange(s)}</td>
                    <td data-label="Shift">{s.label || <span className="muted">—</span>}</td>
                    <td data-label="People">{s.people.map((p) => p.name).join(", ") || <span className="muted">Nobody yet</span>}</td>
                    {admin && (
                      <td>
                        <span className="row-gap">
                          <button
                            type="button"
                            className="btn btn-small"
                            onClick={() => {
                              setEditing(s);
                              window.scrollTo({ top: 0 });
                            }}
                          >
                            Edit
                          </button>
                          <button type="button" className="btn btn-small" onClick={() => remove(s)}>
                            Delete
                          </button>
                        </span>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </>
  );
}

interface FormProps {
  shift: PitShift | null;
  /** The last shift on the schedule: a new one starts when it ends. */
  last: PitShift | undefined;
  people: PitPerson[];
  onSaved: (text: string) => void;
  onCancel: () => void;
  onError: (text: string) => void;
}

function ShiftForm({ shift, last, people, onSaved, onCancel, onError }: FormProps) {
  const [day, setDay] = useState(() => isoDay(shift?.startAt ?? last?.startAt ?? Date.now()));
  const [start, setStart] = useState(() => (shift ? clock(shift.startAt) : last ? clock(last.endAt) : "08:00"));
  const [end, setEnd] = useState(() => (shift ? clock(shift.endAt) : last ? clock(last.endAt * 2 - last.startAt) : "10:00"));
  const [label, setLabel] = useState(shift?.label ?? "");
  const [picked, setPicked] = useState<string[]>(() => shift?.people.map((p) => p.userId) ?? []);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);

  // Someone on this shift who has since left the group still has to be listed, to be taken off.
  const all = useMemo(() => [...people, ...(shift?.people ?? []).filter((p) => !people.some((q) => q.userId === p.userId))], [people, shift]);
  const shown = all.filter((p) => picked.includes(p.userId) || p.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const times = shiftTimes(day, start, end);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!times) return onError("Pick a day, a start and an end.");
    setBusy(true);
    const body: ShiftInput = { ...times, label: label.trim(), userIds: picked };
    try {
      if (shift) await api(`/api/pit/shifts/${encodeURIComponent(shift.id)}`, { method: "PUT", body });
      else {
        await api("/api/pit/shifts", { method: "POST", body });
        // Ready for the next shift: same length, right after this one.
        setDay(isoDay(times.endAt));
        setStart(end);
        setEnd(clock(times.endAt + (times.endAt - times.startAt)));
        setPicked([]);
        setFilter("");
      }
      onSaved(shift ? "Shift saved." : `Added ${fmtDate(times.startAt)}, ${timeRange(times)}.`);
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={submit} aria-label={shift ? "Edit shift" : "Add a shift"}>
      <h2>{shift ? "Edit shift" : "Add a shift"}</h2>
      <div className="pit-shift-times">
        <div className="field">
          <label htmlFor="ps-day">Day</label>
          <input id="ps-day" type="date" required value={day} onChange={(e) => setDay(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="ps-start">Start</label>
          <input id="ps-start" type="time" required value={start} onChange={(e) => setStart(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="ps-end">End</label>
          <input id="ps-end" type="time" required value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="ps-label">Label (optional)</label>
          <input id="ps-label" type="text" maxLength={60} placeholder="Mechanical" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
      </div>
      {times && isoDay(times.endAt) !== day && <p className="hint">Ends the next day.</p>}
      <fieldset className="pit-people">
        <legend>
          People <span className="muted">({picked.length} picked)</span>
        </legend>
        <input type="search" aria-label="Find a person" placeholder="Find a person" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <ul>
          {shown.map((p) => (
            <li key={p.userId}>
              <label>
                <input type="checkbox" checked={picked.includes(p.userId)} onChange={(e) => setPicked((x) => (e.target.checked ? [...x, p.userId] : x.filter((u) => u !== p.userId)))} />
                <Avatar src={p.avatar} name={p.name} />
                {p.name}
              </label>
            </li>
          ))}
        </ul>
        {!shown.length && <p className="muted small">{all.length ? "No one matches." : "The roster is empty. Check the Slack user groups in Settings → Windup Pit."}</p>}
      </fieldset>
      <div className="row-gap">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "Saving…" : shift ? "Save shift" : "Add shift"}
        </button>
        {shift && (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
