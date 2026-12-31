import { useEffect, useRef, useState } from "react";
import { currentShifts, type OnlinePerson } from "../../shared/online.ts";
import type { OnlineState } from "../../shared/state.ts";
import { moveRow, send } from "./send.ts";

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const day = (at: number, now: number) => (new Date(at).toDateString() === new Date(now).toDateString() ? "" : `${new Date(at).toLocaleDateString([], { weekday: "short" })} `);

/** Who is on pit shift, and a way to call someone who isn't here. */
export function PitCrew({ online, now }: { online: OnlineState; now: number }) {
  const { on, next } = currentShifts(online.shifts, now);
  const [find, setFind] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const box = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "c" || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).matches?.("input, textarea, select")) return;
      e.preventDefault();
      box.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!result) return;
    const t = window.setTimeout(() => setResult(null), 15_000);
    return () => window.clearTimeout(t);
  }, [result]);

  const call = async (p: OnlinePerson) => {
    setBusy(true);
    const problem = await send("POST", "/api/online/call", { userId: p.id });
    setBusy(false);
    setResult(problem ? { ok: false, text: problem } : { ok: true, text: `Called ${p.name} in Slack` });
    if (!problem) setFind("");
  };
  const words = find.trim().toLowerCase();
  const shown = online.people.filter((p) => p.name.toLowerCase().includes(words));

  return (
    <section className="panel" aria-label="Pit crew">
      <header className="panel-head">
        <h2>Pit crew</h2>
        {on.length > 0 && <strong className="muted">until {clock(Math.min(...on.map((s) => s.endAt)))}</strong>}
      </header>
      {on.length ? (
        <ul className="shift-now">
          {on.map((s) => (
            <li key={s.id}>
              <strong>{s.people.map((p) => p.name).join(", ") || "Nobody yet"}</strong>
              {s.label && <small>{s.label}</small>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="shift-next">Nobody is on shift now</p>
      )}
      {next.length > 0 && (
        <p className="shift-next">
          Next, {day(next[0].startAt, now)}
          {clock(next[0].startAt)}: {next.flatMap((s) => s.people.map((p) => p.name)).join(", ") || "nobody yet"}
        </p>
      )}
      <h3>Call to pit</h3>
      {online.callsOn ? (
        <>
          <input
            ref={box}
            type="search"
            aria-label="Find a person to call"
            placeholder="C, then type a name"
            value={find}
            autoComplete="off"
            onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") e.currentTarget.blur();
              // Enter goes to the button instead of pressing it, so nobody is called by accident.
              if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.parentElement?.querySelector<HTMLElement>("[data-row]")?.focus();
              }
            }}
          />
          <ul className="call-list" onKeyDown={moveRow}>
            {shown.map((p) => (
              <li key={p.id}>
                {p.name}
                <button type="button" data-row className="btn" disabled={busy} aria-label={`Call ${p.name}`} onClick={() => call(p)}>
                  Call
                </button>
              </li>
            ))}
            {!shown.length && <li className="muted">No one by that name</li>}
          </ul>
        </>
      ) : (
        <p className="shift-next">Off. An admin can turn it on in Windup Dashboard</p>
      )}
      <p role="status" className={`call-status tone-${result?.ok === false ? "bad" : "good"}`} style={{ color: "var(--tone)" }}>
        {result?.text ?? ""}
      </p>
    </section>
  );
}
