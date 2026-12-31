import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  durationText,
  parseChecklist,
  progress,
  suggestBattery,
  weakReason,
  type Battery,
  type BatteryStatus,
  type CrewState,
} from "../../shared/crew.ts";
import type { OnlineState, PitState } from "../../shared/state.ts";
import { PitCrew } from "./PitCrew.tsx";
import { moveRow, useSend } from "./send.ts";

export function CrewScreen({ state, crew, online }: { state: PitState; crew: CrewState; online: OnlineState | null }) {
  return (
    <div className={online?.connected ? "crew crew-3" : "crew"}>
      <Checklist crew={crew} fixed={!!online?.checklistOnline} />
      <Batteries state={state} batteries={crew.batteries} />
      {online?.connected && <PitCrew online={online} now={state.now} />}
    </div>
  );
}

/** `fixed`: admins change the items in Windup Dashboard. */
function Checklist({ crew, fixed }: { crew: CrewState; fixed: boolean }) {
  const { error, run: request } = useSend();
  const [editing, setEditing] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const { done, total } = progress(crew.checklist, crew.run);
  const ready = done === total;

  // Start on the first thing left to do, so the arrow keys and Space work right away.
  useEffect(() => {
    if (!editing) (list.current?.querySelector<HTMLElement>('[aria-checked="false"]') ?? list.current?.querySelector<HTMLElement>("[data-row]"))?.focus();
  }, [crew.run.id, editing]);

  if (editing && !fixed) return <EditChecklist source={crew.checklist} close={() => setEditing(false)} />;
  return (
    <section className="panel" aria-label="Checklist">
      <header className="panel-head">
        <h2>{crew.run.label} checklist</h2>
        <strong className={ready ? "count-ready" : "count-left"}>{ready ? "Ready" : `${total - done} left`}</strong>
      </header>
      <ul className="ticks" ref={list} onKeyDown={moveRow}>
        {parseChecklist(crew.checklist).map((l) =>
          l.heading ? (
            <li key={`${l.text}:`} className="ticks-heading">
              {l.text}
            </li>
          ) : (
            <li key={l.text}>
              <button
                type="button"
                role="checkbox"
                data-row
                aria-checked={!!crew.run.done[l.text]}
                onClick={() => request("POST", "/tick", { run: crew.run.id, item: l.text, done: !crew.run.done[l.text] })}
              >
                <i aria-hidden="true">{crew.run.done[l.text] ? "✓" : ""}</i>
                {l.text}
              </button>
            </li>
          ),
        )}
      </ul>
      <footer className="panel-foot">
        <button type="button" className="btn" onClick={() => request("POST", "/start-over", {})} disabled={done === 0}>
          Start over
        </button>
        {!fixed && (
          <button type="button" className="btn" onClick={() => setEditing(true)}>
            Edit list
          </button>
        )}
        <span role="alert" className="panel-error">
          {error}
        </span>
      </footer>
    </section>
  );
}

function EditChecklist({ source, close }: { source: string; close: () => void }) {
  const { error, run: request } = useSend();
  const [text, setText] = useState(source);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await request("PUT", "/checklist", { source: text })) close();
  };
  return (
    <form className="panel" onSubmit={save} onKeyDown={(e) => e.key === "Escape" && close()}>
      <header className="panel-head">
        <h2>Edit checklist</h2>
      </header>
      <label htmlFor="checklist-text">One item per line. End a line with : to make it a heading. Every match uses this list.</label>
      <textarea id="checklist-text" className="edit-list" autoFocus value={text} onChange={(e) => setText(e.target.value)} />
      <footer className="panel-foot">
        <button type="submit" className="btn btn-primary">
          Save
        </button>
        <button type="button" className="btn" onClick={close}>
          Cancel
        </button>
        <span role="alert" className="panel-error">
          {error}
        </span>
      </footer>
    </form>
  );
}

function Batteries({ state, batteries }: { state: PitState; batteries: Battery[] }) {
  const { error, run: request } = useSend();
  const [name, setName] = useState("");
  const now = state.now;
  const live = state.robot && !state.robot.fmsAttached ? state.robot.battery.name : null;
  const next = suggestBattery(batteries, now);
  const inRobot = batteries.find((b) => b.status === "robot");
  const move = (b: Battery, status: BatteryStatus) => request("PUT", "/batteries", { name: b.name, status });
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (await request("POST", "/batteries", { name })) setName("");
  };
  const order: BatteryStatus[] = ["robot", "empty", "charging", "retired"];
  const rows = [...batteries].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));

  return (
    <section className="panel" aria-label="Batteries">
      <div className="bat-top">
        <div className={next && !weakReason(next) ? "bat-next" : "bat-next bat-none"}>
          <span>Use next</span>
          <strong>{next?.name ?? "None charging"}</strong>
          <small>{next ? (weakReason(next) ?? `On the charger ${durationText(now - next.since)}`) : "Put a battery on the charger"}</small>
        </div>
        <div>
          <span>In the robot</span>
          <strong>{live ?? inRobot?.name ?? "Unknown"}</strong>
          <small>{live ? "Read from its tag now" : inRobot ? `Put in ${durationText(now - inRobot.since)} ago` : "Not read yet"}</small>
        </div>
      </div>
      <ul className="bats" onKeyDown={moveRow}>
        {rows.map((b) => {
          const weak = weakReason(b);
          const isLive = b.name === live;
          return (
            <li key={b.name} className={`bat bat-${b.status}`}>
              <div>
                <strong>{b.name}</strong> <span>{statusText(b, now)}</span>
                <small className={weak ? "bat-weak" : ""}>
                  {weak ?? [b.uses === 1 ? "1 use" : `${b.uses} uses`, b.recentMinVolts.length ? `low of ${b.recentMinVolts[0].toFixed(1)} V last time` : ""].filter(Boolean).join(" · ")}
                </small>
              </div>
              {isLive ? null : b.status === "retired" ? (
                <button type="button" className="btn" data-row onClick={() => move(b, "empty")}>
                  Bring back
                </button>
              ) : (
                <>
                  {b.status !== "robot" && !live && (
                    <button type="button" className="btn" onClick={() => move(b, "robot")}>
                      In robot
                    </button>
                  )}
                  {b.status === "charging" ? (
                    <button type="button" className="btn" data-row onClick={() => move(b, "empty")}>
                      Off charger
                    </button>
                  ) : (
                    <button type="button" className="btn btn-primary" data-row onClick={() => move(b, "charging")}>
                      On charger
                    </button>
                  )}
                  <button type="button" className="btn" aria-label={`Retire ${b.name}`} onClick={() => move(b, "retired")}>
                    Retire
                  </button>
                </>
              )}
            </li>
          );
        })}
        {!rows.length && <li className="muted">Batteries appear here when the robot reads their tags. You can also add them by name.</li>}
      </ul>
      <form className="panel-foot" onSubmit={add}>
        <label htmlFor="battery-name">Add battery</label>
        <input id="battery-name" value={name} autoComplete="off" maxLength={30} placeholder="Same name as its tag" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()} />
        <button type="submit" className="btn">
          Add
        </button>
        <span role="alert" className="panel-error">
          {error}
        </span>
      </form>
    </section>
  );
}

function statusText(b: Battery, now: number): string {
  const time = durationText(now - b.since);
  switch (b.status) {
    case "robot":
      return `In the robot${b.lastFor ? ` for ${b.lastFor}` : ""}`;
    case "charging":
      return `Charging ${time}`;
    case "empty":
      return "Needs charging";
    case "retired":
      return "Retired";
  }
}
