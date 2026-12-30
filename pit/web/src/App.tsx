import { useEffect, useState } from "react";
import logo from "../../../dashboard/public/logo.png";
import { setupChecks, type Check, type PitState } from "../../shared/state.ts";
import { Setup } from "./Setup.tsx";
import { usePitState } from "./usePitState.ts";

const SCREENS = [
  { key: "1", name: "Match", coming: "Next match, queue status, rankings, schedule and the event stream", phase: 1 },
  { key: "2", name: "Crew", coming: "Checklist, batteries, shifts and call to pit", phase: 2 },
  { key: "3", name: "Robot", coming: "CAN devices, readiness tiles and pit tests", phase: 3 },
  { key: "4", name: "Logs", coming: "Match reports, field replay and the 3D model", phase: 5 },
  { key: "5", name: "Gear", coming: "Packing and borrowed tools", phase: 2 },
  { key: "0", name: "Setup", coming: "", phase: 0 },
] as const;
type Key = (typeof SCREENS)[number]["key"];

export function App() {
  const state = usePitState();
  const [screen, setScreen] = useState<Key>("0");
  const [streamOn, setStreamOn] = useState(true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).matches?.("input, textarea, select")) return;
      const hit = SCREENS.find((s) => s.key === e.key);
      if (hit) setScreen(hit.key);
      else if (e.key.toLowerCase() === "v") setStreamOn((on) => !on);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const current = SCREENS.find((s) => s.key === screen)!;
  return (
    <div className="pit">
      <header className="pit-bar">
        <img src={logo} alt="" className="pit-logo" />
        <h1>Windup Pit</h1>
        <StatusChips state={state} />
        <Clock />
      </header>
      <main className="pit-main">
        {!state ? (
          <div className="pit-message" role="alert">
            <h2>Waiting for the pit server</h2>
            <p>This screen comes back on its own. If it doesn't, restart the Mac mini.</p>
          </div>
        ) : screen === "0" ? (
          <Setup state={state} streamOn={streamOn} />
        ) : (
          <div className="pit-message">
            <h2>{current.name}</h2>
            <p>{current.coming}</p>
            <p className="muted">Not built yet: phase {current.phase}</p>
          </div>
        )}
      </main>
      <nav className="pit-keys" aria-label="Screens">
        {SCREENS.map((s) => (
          <button key={s.key} type="button" aria-current={s.key === screen ? "page" : undefined} onClick={() => setScreen(s.key)}>
            <kbd>{s.key}</kbd> {s.name}
          </button>
        ))}
        <button type="button" className="pit-keys-end" onClick={() => setStreamOn((on) => !on)}>
          <kbd>V</kbd> Video {streamOn ? "off" : "on"}
        </button>
      </nav>
    </div>
  );
}

const CHIPS: Check["id"][] = ["robot", "battery", "internet"];

function StatusChips({ state }: { state: PitState | null }) {
  const checks = state ? setupChecks(state).filter((c) => CHIPS.includes(c.id)) : [];
  return (
    <ul className="pit-chips">
      {checks.map((c) => (
        <li key={c.id} className={`tone-${c.tone}`}>
          {/* "Battery 7" already says it's a battery. */}
          {!c.value.startsWith(c.label) && <span>{c.label}</span>} <strong>{c.value}</strong>
        </li>
      ))}
    </ul>
  );
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return <time className="pit-clock">{now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>;
}
