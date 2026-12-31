import { useEffect, useState } from "react";
import logo from "../../../dashboard/public/logo.png";
import { clockText, countdown, matchName, nextMatch, sideOf } from "../../shared/event.ts";
import { setupChecks, type Check, type PitState } from "../../shared/state.ts";
import { progress } from "../../shared/crew.ts";
import { CrewScreen } from "./CrewScreen.tsx";
import { GearScreen } from "./Gear.tsx";
import { LogsScreen } from "./Logs.tsx";
import { ModelScreen } from "./Model.tsx";
import { MATCH_VIEWS, MatchScreen, type MatchView } from "./Match.tsx";
import { Setup } from "./Setup.tsx";
import { RobotScreen } from "./RobotScreen.tsx";
import { usePitState, type Live } from "./usePitState.ts";

const SCREENS = [
  { key: "1", name: "Match" },
  { key: "2", name: "Crew" },
  { key: "3", name: "Robot" },
  { key: "4", name: "Logs" },
  { key: "5", name: "Gear" },
  { key: "0", name: "Setup" },
] as const;
type Key = (typeof SCREENS)[number]["key"];

export function App() {
  const live = usePitState();
  const { state } = live;
  const [screen, setScreen] = useState<Key>("1");
  const [view, setView] = useState<MatchView>("video");
  const [streamOn, setStreamOn] = useState(true);
  const [showTest, setShowTest] = useState(false);
  const [showModel, setShowModel] = useState(false);
  const [replaying, setReplaying] = useState<string | null>(null);

  // A pit test that starts brings itself up, unless someone is in the middle of typing.
  const testing = state?.robot?.fmsAttached === false && live.pitTest?.current ? live.pitTest.current.report.run : null;
  useEffect(() => {
    if (testing === null) return;
    setShowTest(true);
    if (!document.activeElement?.matches("input, textarea, select")) setScreen("3");
  }, [testing]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).matches?.("input, textarea, select")) return;
      const key = e.key.toLowerCase();
      const hit = SCREENS.find((s) => s.key === key);
      const next = MATCH_VIEWS.find((v) => v.key === key);
      if (hit) {
        // Otherwise the 5 that opens Gear would be typed into its team box.
        e.preventDefault();
        setScreen(hit.key);
      } else if (key === "v") {
        // From another view, V goes back to the video. On the video, it turns it on or off.
        if (screen === "1" && view !== "video") setView("video");
        else setStreamOn((on) => !on);
      } else if (screen === "4" && key === "m") setShowModel((on) => !on);
      else if (screen === "3" && key === "t") setShowTest((on) => !on);
      else if (screen === "3" && key === "escape") setShowTest(false);
      else if (screen === "1" && key === "escape") setView("video");
      else if (screen === "1" && next) {
        // Otherwise the M that opens the map would be typed into its search box.
        e.preventDefault();
        setView((v) => (v === next.view ? "video" : next.view));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [screen, view]);

  const needed = live.crew?.loans.filter((l) => l.status === "needed").length ?? 0;
  return (
    <div className="pit">
      <header className="pit-bar">
        <img src={logo} alt="" className="pit-logo" />
        <h1>Windup Pit</h1>
        {state?.eventSource === "demo" && <strong className="pit-demo">DEMO EVENT</strong>}
        <Chips live={live} showNext={screen !== "1" || view === "bracket"} />
        <Clock />
      </header>
      <main className="pit-main">
        {!state ? (
          <div className="pit-message" role="alert">
            <h2>Waiting for the pit server</h2>
            <p>This screen comes back on its own. If it doesn't, restart the pit computer.</p>
          </div>
        ) : screen === "0" ? (
          <Setup state={state} online={live.online} streamOn={streamOn} />
        ) : screen === "1" ? (
          <MatchScreen state={state} event={live.event} view={view} streamOn={streamOn} />
        ) : screen === "2" && live.crew ? (
          <CrewScreen state={state} crew={live.crew} online={live.online} />
        ) : screen === "3" ? (
          <RobotScreen state={state} crew={live.crew} pitTest={live.pitTest} showTest={showTest} />
        ) : screen === "5" && live.crew ? (
          <GearScreen state={state} crew={live.crew} event={live.event} />
        ) : screen === "4" && showModel && live.model ? (
          <ModelScreen state={live.model} />
        ) : screen === "4" && live.logs ? (
          <LogsScreen logs={live.logs} replaying={replaying} onReplay={setReplaying} />
        ) : null}
      </main>
      <nav className="pit-keys" aria-label="Screens">
        {SCREENS.map((s) => (
          <button key={s.key} type="button" aria-current={s.key === screen ? "page" : undefined} onClick={() => setScreen(s.key)}>
            <kbd>{s.key}</kbd> {s.name}
            {s.key === "5" && needed > 0 && <b className="pit-badge">{needed} needed back</b>}
          </button>
        ))}
        <span className="pit-keys-end">
          {screen === "1" &&
            MATCH_VIEWS.map((v) => (
              <button key={v.key} type="button" aria-pressed={v.view === view} onClick={() => setView(v.view === view ? "video" : v.view)}>
                <kbd>{v.key.toUpperCase()}</kbd> {v.name}
              </button>
            ))}
          {screen === "4" && (
            <button type="button" aria-pressed={showModel} onClick={() => setShowModel((on) => !on)}>
              <kbd>M</kbd> {showModel ? "Reports" : "3D model"}
            </button>
          )}
          {screen === "3" && (
            <button type="button" aria-pressed={showTest} onClick={() => setShowTest((on) => !on)}>
              <kbd>T</kbd> Pit test
            </button>
          )}
          <button
            type="button"
            onClick={() => (screen === "1" && view !== "video" ? setView("video") : setStreamOn((on) => !on))}
          >
            <kbd>V</kbd> Video{screen === "1" && view !== "video" ? "" : streamOn ? " off" : " on"}
          </button>
        </span>
      </nav>
    </div>
  );
}

const CHIPS: Check["id"][] = ["robot", "battery", "internet"];

function Chips({ live, showNext }: { live: Live; showNext: boolean }) {
  const { state } = live;
  const ticks = live.crew && progress(live.crew.checklist, live.crew.run);
  const checks = state ? setupChecks(state).filter((c) => CHIPS.includes(c.id)) : [];
  return (
    <ul className="pit-chips">
      {state && showNext && <NextChip live={live} state={state} />}
      {state && ticks && (
        <li className={ticks.done === ticks.total ? "tone-good" : "tone-off"}>
          <span>Checklist</span> <strong>{ticks.done === ticks.total ? "Ready" : `${ticks.done}/${ticks.total}`}</strong>
        </li>
      )}
      {checks.map((c) => (
        <li key={c.id} className={`tone-${c.tone}`}>
          {/* "Battery 7" already says it's a battery. */}
          {!c.value.startsWith(c.label) && <span>{c.label}</span>} <strong>{c.value}</strong>
        </li>
      ))}
    </ul>
  );
}

function NextChip({ live, state }: { live: Live; state: PitState }) {
  const team = String(state.team);
  const m = live.event && nextMatch(live.event, team);
  if (!m) return null;
  const c = countdown(m, state.eventNow);
  return (
    <li className={`side-${sideOf(m, team)}`}>
      <strong>{matchName(m)}</strong> {c.label} {c.left !== null && <strong>{clockText(c.left)}</strong>}
    </li>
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
