import { useEffect, useRef, useState, type FormEvent } from "react";
import { durationText, newLoanSchema, type CrewState, type Loan, type LoanStatus } from "../../shared/crew.ts";
import type { EventData } from "../../shared/event.ts";
import type { PitState } from "../../shared/state.ts";
import { moveRow, useSend } from "./send.ts";

const EMPTY = { team: "", item: "", qty: "1" };

/** Tools and parts other teams have borrowed from us, or that we gave them. */
export function GearScreen({ state, crew, event }: { state: PitState; crew: CrewState; event: EventData | null }) {
  const { error, run: request } = useSend();
  const [form, setForm] = useState(EMPTY);
  const [problem, setProblem] = useState("");
  const team = useRef<HTMLInputElement>(null);
  useEffect(() => {
    team.current?.focus();
  }, []);

  const set = (key: keyof typeof EMPTY) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setProblem("");
  };
  const add = async (e: FormEvent, given = false) => {
    e.preventDefault();
    const loan = newLoanSchema.safeParse({ ...form, given, qty: form.qty.trim() === "" ? NaN : Number(form.qty) });
    if (!loan.success) return setProblem(loan.error.issues[0].message);
    if (!(await request("POST", "/loans", loan.data))) return;
    setForm(EMPTY);
    team.current?.focus();
  };
  const mark = (l: Loan, status: LoanStatus) => request("PUT", "/loans", { id: l.id, status });
  const out = crew.loans.filter((l) => l.status === "out" || l.status === "needed");
  const back = crew.loans.filter((l) => l.status === "returned");
  const given = crew.loans.filter((l) => l.status === "given");
  const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const pit = (t: string) => event?.pits[t];

  return (
    <div className="gear">
      <form className="gear-form" onSubmit={add} onKeyDown={(e) => e.key === "Escape" && (document.activeElement as HTMLElement).blur()}>
        <h2>
          Lend or give <small className="muted">Esc, then a number key, changes screens</small>
        </h2>
        <label>
          Team
          <input ref={team} className="gear-team" value={form.team} maxLength={20} autoComplete="off" onChange={set("team")} />
        </label>
        <label className="gear-grow">
          What they took
          <input value={form.item} maxLength={80} autoComplete="off" onChange={set("item")} />
        </label>
        <label>
          Qty
          <input className="gear-qty" value={form.qty} inputMode="numeric" maxLength={3} autoComplete="off" onFocus={(e) => e.target.select()} onChange={set("qty")} />
        </label>
        <button type="submit" className="btn btn-primary">
          Lend
        </button>
        <button type="button" className="btn" onClick={(e) => add(e, true)} title="Theirs to keep">
          Give
        </button>
        <span role="alert" className="panel-error">
          {problem || error}
        </span>
      </form>
      <section className="gear-out" aria-label="Borrowed from us">
        <h2>
          Borrowed from us <span>{out.length || "nothing out"}</span>
        </h2>
        <ul onKeyDown={moveRow}>
          {out.map((l) => (
            <li key={l.id} className={l.status === "needed" ? "loan-needed" : ""}>
              <strong className="loan-team">{l.team}</strong>
              <span className="loan-pit">{pit(l.team) ? `Pit ${pit(l.team)}` : ""}</span>
              <span className="loan-item">
                {l.qty > 1 && <b>{l.qty} × </b>}
                {l.item}
              </span>
              <span className="loan-time">{l.status === "needed" ? <b>Need it back</b> : `Out ${durationText(state.now - l.borrowedAt)}`}</span>
              <button type="button" className="btn" aria-pressed={l.status === "needed"} onClick={() => mark(l, l.status === "needed" ? "out" : "needed")}>
                {l.status === "needed" ? "No rush" : "Need it back"}
              </button>
              <button type="button" className="btn" onClick={() => mark(l, "given")}>
                Theirs to keep
              </button>
              <button type="button" className="btn btn-primary" data-row onClick={() => mark(l, "returned")}>
                Returned
              </button>
            </li>
          ))}
        </ul>
      </section>
      {(back.length > 0 || given.length > 0) && (
        <div className="gear-history">
          <History title="Returned" rows={back} time={(l) => clock(l.returnedAt!)} action="Undo" act={(l) => mark(l, "out")} />
          <History title={`Given away ${crew.givenCount || ""}`} rows={given} time={(l) => clock(l.borrowedAt)} action="Expect it back" act={(l) => mark(l, "out")} />
        </div>
      )}
    </div>
  );
}

function History(props: { title: string; rows: Loan[]; time: (l: Loan) => string; action: string; act: (l: Loan) => void }) {
  return (
    <section aria-label={props.title}>
      <h2>{props.title}</h2>
      <ul onKeyDown={moveRow}>
        {props.rows.map((l) => (
          <li key={l.id}>
            <strong className="loan-team">{l.team}</strong>
            <span className="loan-item">
              {l.qty > 1 && `${l.qty} × `}
              {l.item}
            </span>
            <span className="loan-time">{props.time(l)}</span>
            <button type="button" className="btn" data-row onClick={() => props.act(l)}>
              {props.action}
            </button>
          </li>
        ))}
        {!props.rows.length && <li>None yet</li>}
      </ul>
    </section>
  );
}
