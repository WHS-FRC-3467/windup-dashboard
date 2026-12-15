import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import type { RosterReviewNote, RosterReviewPerson, RosterReviewResponse } from "../../../../../src/api/types";
import { api, errorMessage } from "../../../api";
import { Avatar, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDateTime, hrs, pct } from "../../../format";

const NOTE_MAX = 2000;
type Sel = { userId: string; month: string };

/**
 * Monthly roster review: each student's core attendance per month of the season, flagged below the threshold,
 * with staff-only notes per student per month (e.g. from a check-in with two mentors). Also each student's
 * varsity letter and membership progress, in full on their People page.
 */
export function RosterReviewPage() {
  const [season, setSeason] = useState<number | null>(null);
  const { data, error, loading, reload, setData } = useApi<RosterReviewResponse>(`/api/roster-review${season ? `?season=${season}` : ""}`);
  const [filter, setFilter] = useState("");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [sel, setSel] = useState<Sel | null>(null);

  const notes = useMemo(() => {
    const m = new Map<string, RosterReviewNote>();
    for (const n of data?.notes ?? []) m.set(`${n.userId} ${n.month}`, n);
    return m;
  }, [data]);

  const people = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (data?.people ?? []).filter(
      (p) =>
        (!f || p.name.toLowerCase().includes(f) || p.usergroups.some((g) => g.toLowerCase().includes(f))) &&
        (!flaggedOnly || p.flaggedMonths > 0 || p.year.flagged),
    );
  }, [data, filter, flaggedOnly]);

  const flaggedCount = (data?.people ?? []).filter((p) => p.flaggedMonths > 0 || p.year.flagged).length;
  const selPerson = sel ? data?.people.find((p) => p.userId === sel.userId) : undefined;
  const selMonth = sel ? data?.months.find((m) => m.key === sel.month) : undefined;

  const saveNote = (n: RosterReviewNote | null, userId: string, month: string) =>
    setData((d) => {
      if (!d) return d;
      const rest = d.notes.filter((x) => !(x.userId === userId && x.month === month));
      return { ...d, notes: n ? [...rest, n] : rest };
    });

  return (
    <>
      <PageHeader title="Roster review" />
      <p className="muted">
        Core attendance per month. Months below {data ? pct(data.threshold) : "the threshold"} are flagged once they end, and the season so far is
        flagged too. Click a month to read or write a note (staff only; students never see notes). A dot marks a month with a note.
      </p>
      <div className="toolbar">
        <label className="inline-field">
          <span>Season</span>
          <select value={data?.season ?? ""} onChange={(e) => (setSel(null), setSeason(Number(e.target.value)))}>
            {(data?.seasons ?? []).map((s) => (
              <option key={s.season} value={s.season}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-field">
          <span>Search</span>
          <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name or group" />
        </label>
        <label className="field-check">
          <input type="checkbox" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} /> Flagged only {data ? `(${flaggedCount})` : ""}
        </label>
      </div>
      {error && <ErrorBox message={error} onRetry={reload} />}

      {sel && selPerson && selMonth && (
        <NotePanel
          key={`${sel.userId} ${sel.month}`}
          person={selPerson}
          month={sel.month}
          monthLabel={`${selMonth.label} ${sel.month.slice(0, 4)}`}
          ended={selMonth.ended}
          note={notes.get(`${sel.userId} ${sel.month}`) ?? null}
          onSaved={(n) => saveNote(n, sel.userId, sel.month)}
          onClose={() => setSel(null)}
        />
      )}

      {loading && !data ? (
        <Loading />
      ) : data && people.length === 0 ? (
        <div className="empty">{flaggedOnly ? "Nobody is flagged." : "No students with core events this season yet."}</div>
      ) : data ? (
        <div className="table-wrap">
          <table className="table rr-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                {data.months.map((m) => (
                  <th key={m.key} scope="col" className="num" title={m.ended ? undefined : "This month so far"}>
                    {m.label}
                    {!m.ended && "*"}
                  </th>
                ))}
                <th scope="col" className="num rr-year">
                  Season
                </th>
                <th scope="col" className="num" title="Months flagged">
                  Flags
                </th>
                <th scope="col" className="num" title="Membership requirements met this season">
                  Member
                </th>
                {data.people.some((p) => p.varsity) && (
                  <th scope="col" className="num" title="Varsity letter requirements met this season">
                    Letter
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <Row key={p.userId} p={p} months={data.months} notes={notes} sel={sel} onPick={(month) => setSel({ userId: p.userId, month })} />
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="muted small">
        Attendance counts core events only (regular meetings and competitions) since a student first used the bot; bonus and volunteer events never count
        against anyone. * = month in progress. Student letters and membership: the Member and Letter columns count requirements met; open a student for the
        list.
      </p>
    </>
  );
}

function Row({
  p,
  months,
  notes,
  sel,
  onPick,
}: {
  p: RosterReviewPerson;
  months: RosterReviewResponse["months"];
  notes: Map<string, RosterReviewNote>;
  sel: Sel | null;
  onPick: (month: string) => void;
}) {
  const to = `/attendance/people/${encodeURIComponent(p.userId)}`;
  return (
    <tr>
      <th scope="row">
        <span className="person">
          <Avatar src={p.avatar} name={p.name} />
          <Link to={to}>{p.name}</Link>
        </span>
      </th>
      {months.map((m) => {
        const c = p.months[m.key];
        const hasNote = notes.has(`${p.userId} ${m.key}`);
        const cls = ["rr-cell", c?.flagged && "rr-flag", !m.ended && "rr-partial", sel?.userId === p.userId && sel.month === m.key && "rr-selected"]
          .filter(Boolean)
          .join(" ");
        const desc = c && c.eligible > 0 ? `${c.attended} of ${c.eligible} core events` : "No core events";
        return (
          <td key={m.key} className={cls}>
            <button type="button" onClick={() => onPick(m.key)} title={`${desc}${hasNote ? " · has a note" : ""}`} aria-label={`${p.name}, ${m.label}: ${desc}${c?.flagged ? ", flagged" : ""}${hasNote ? ", has a note" : ""}`}>
              <span className={hasNote ? "rr-has-note" : undefined}>{c && c.eligible > 0 ? pct(c.rate) : <span className="muted">—</span>}</span>
            </button>
          </td>
        );
      })}
      <td className={`num rr-year${p.year.flagged ? " danger" : ""}`} title={`${p.year.attended} of ${p.year.eligible} core events`}>
        <strong>{p.year.eligible > 0 ? pct(p.year.rate) : <span className="muted">—</span>}</strong>
      </td>
      <td className="num">{p.flaggedMonths || <span className="muted">0</span>}</td>
      <td className={`num${p.membership.met === p.membership.total ? " ok-text" : ""}`}>
        {p.membership.met}/{p.membership.total}
      </td>
      {p.varsity !== undefined && p.varsity !== null && (
        <td className={`num${p.varsity.met === p.varsity.total ? " ok-text" : ""}`}>
          <Link to={to}>
            {p.varsity.met}/{p.varsity.total}
          </Link>
        </td>
      )}
    </tr>
  );
}

function NotePanel(props: {
  person: RosterReviewPerson;
  month: string;
  monthLabel: string;
  ended: boolean;
  note: RosterReviewNote | null;
  onSaved: (n: RosterReviewNote | null) => void;
  onClose: () => void;
}) {
  const { person: p, month, note } = props;
  const c = p.months[month];
  const [text, setText] = useState(note?.note ?? "");
  const [busy, setBusy] = useState(false);
  const flash = useFlash();
  useEffect(() => setText(note?.note ?? ""), [note]);
  const dirty = text.trim() !== (note?.note ?? "");

  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ note: RosterReviewNote | null }>("/api/roster-review/notes", { method: "PUT", body: { userId: p.userId, month, note: text } });
      props.onSaved(r.note);
      flash.show("good", r.note ? "Note saved." : "Note deleted.");
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card rr-panel" aria-label={`${p.name}, ${props.monthLabel}`}>
      <div className="page-header">
        <h3>
          {p.name}, {props.monthLabel}
        </h3>
        <div className="page-actions">
          <Link className="btn btn-small" to={`/attendance/people/${encodeURIComponent(p.userId)}`}>
            Open person
          </Link>
          <button type="button" className="btn btn-small btn-ghost" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
      <p>
        {c && c.eligible > 0 ? (
          <>
            {c.attended} of {c.eligible} core events ({pct(c.rate)}), {hrs(c.coreHours)} core hours{props.ended ? "" : " so far"}.
            {c.flagged && <strong className="danger"> Below the threshold.</strong>}
          </>
        ) : (
          <span className="muted">No core events this month.</span>
        )}
      </p>
      {flash.node}
      <label className="field">
        <span>Staff note (check-in, warning, plan)</span>
        <textarea value={text} maxLength={NOTE_MAX} onChange={(e) => setText(e.target.value)} placeholder="e.g. Check-in with two mentors on Nov 30: schedule conflict with a sport until Dec 15." />
      </label>
      {note && (
        <p className="muted small">
          Last saved {fmtDateTime(note.updatedAt)} by {note.updatedBy}
        </p>
      )}
      <div className="btn-row">
        <button type="button" className="btn btn-primary btn-small" disabled={busy || !dirty} onClick={save}>
          {busy ? "Saving…" : text.trim() || !note ? "Save note" : "Delete note"}
        </button>
      </div>
    </section>
  );
}
