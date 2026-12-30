import type { CrewState } from "../../shared/crew.ts";
import { deviceName } from "../../shared/names.ts";
import { gradeRun, shownRun, type PitTestState } from "../../shared/pitTest.ts";
import { BUSY_BUS_PERCENT, readyTiles, verdict } from "../../shared/ready.ts";
import type { PitState } from "../../shared/state.ts";
import { PitTestPanel } from "./PitTest.tsx";

interface Props {
  state: PitState;
  crew: CrewState | null;
  pitTest: PitTestState | null;
  /** Show the pit test's steps instead of the device list. */
  showTest: boolean;
}

export function RobotScreen({ state, crew, pitTest, showTest }: Props) {
  const tiles = readyTiles(state, crew, pitTest);
  // Old values are never shown: on the field or unplugged, there is nothing to list.
  const r = state.robot && state.robot.fmsAttached === false ? state.robot : null;
  const run = pitTest && shownRun(pitTest, r !== null);
  const testing = run && run.id === null ? gradeRun(run, pitTest.normals) : null;
  const v = testing
    ? run!.report.state === "paused"
      ? { tone: "warn", text: "Paused: hold both triggers" }
      : { tone: "good", text: `Testing: ${run!.report.steps[run!.report.step]?.name ?? ""}` }
    : verdict(state, tiles);
  return (
    <div className="robot">
      <div className={`robot-verdict tone-${v.tone}`} role="status">
        <strong>{v.text}</strong>
        <span>{!testing && crew && crew.run.label !== "Practice" ? `for ${crew.run.label}` : ""}</span>
      </div>
      <ul className="robot-tiles">
        {tiles.map((t) => (
          <li key={t.id} className={`tone-${t.tone} tile-${t.id}`}>
            <span>{t.label}</span>
            <strong>{t.value}</strong>
            <small>{t.detail}</small>
          </li>
        ))}
      </ul>
      {showTest && pitTest ? (
        <PitTestPanel pit={pitTest} run={run} />
      ) : (
        <div className="robot-lists">
          <section aria-label="Devices">
            <h2>Devices</h2>
            {r?.devices.length ? (
              <ul className="devices">
                {r.devices.map((d) => (
                  <li key={d.name} className={d.connected ? "tone-good" : "tone-bad"}>
                    <i aria-hidden="true">{d.connected ? "✓" : "✕"}</i> {deviceName(d.name)}
                    {!d.connected && <b> missing</b>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">Listed when robot code is running and plugged in</p>
            )}
          </section>
          <section aria-label="Alerts and buses">
            <h2>CAN buses</h2>
            {r?.buses.length ? (
              <ul className="buses">
                {r.buses.map((b) => (
                  <li key={b.name} className={!b.up ? "tone-bad" : b.newErrors || (b.load ?? 0) > BUSY_BUS_PERCENT ? "tone-warn" : "tone-good"}>
                    <b>{b.name}</b>
                    <meter min={0} max={100} value={b.load ?? 0} aria-label={`${b.name} load`} />
                    <span>{b.up ? (b.load === null ? "" : `${Math.round(b.load)}%`) : "Down"}</span>
                    <span>{b.newErrors ? `${b.newErrors} new errors` : "No new errors"}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No bus in use</p>
            )}
            <h2>Alerts</h2>
            {r?.alerts.length ? (
              <ul className="alerts">
                {r.alerts.map((a, i) => (
                  <li key={i} className={a.level === "high" ? "tone-bad" : a.level === "medium" ? "tone-warn" : "tone-off"}>
                    {a.text}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">{r?.systemConnected ? "None" : "Shown when the robot is connected"}</p>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
