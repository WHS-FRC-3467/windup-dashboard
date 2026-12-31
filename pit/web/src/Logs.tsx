import { useEffect, useRef, useState } from "react";
import { deviceName } from "../../shared/names.ts";
import { earlierReports, logEvent, logName, logTone, matchClock, problems, usualAmps, type LogEntry, type LogFinding, type LogsState } from "../../shared/logReport.ts";
import { firstLayout, layoutKey, replayName, type ViewerInfo } from "../../shared/replay.ts";
import { VoltsChart } from "./VoltsChart.tsx";

const when = (at: number) => new Date(at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const MARK = { good: "✓", warn: "!", bad: "✕", off: "–" } as const;

export function LogsScreen({ logs, replaying, onReplay }: { logs: LogsState; replaying: string | null; onReplay: (path: string | null) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  // Follows the newest log until someone picks another.
  const log = logs.logs.find((l) => l.path === picked) ?? logs.logs.find((l) => l.report && l.report.enabledSeconds > 0) ?? logs.logs[0];

  useEffect(() => {
    list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [log?.path]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || !log || (e.target as HTMLElement).matches?.("input, textarea, select")) return;
      const key = e.key.toLowerCase();
      if (key === "escape") onReplay(null);
      else if (replaying) return;
      else if (key === "r" && logs.canReplay) onReplay(log.path);
      else if (key === "arrowdown" || key === "arrowup") {
        e.preventDefault();
        const at = logs.logs.indexOf(log) + (key === "arrowdown" ? 1 : -1);
        if (logs.logs[at]) setPicked(logs.logs[at].path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const open = replaying ? logs.logs.find((l) => l.path === replaying) : undefined;
  if (open) return <Replay log={open} onClose={() => onReplay(null)} />;
  if (!log)
    return (
      <div className="pit-message">
        <h2>No logs yet</h2>
        <p>They are copied when the robot is plugged in and disabled. A report for each match then appears here.</p>
      </div>
    );
  return (
    <div className="logs">
      <section className="logs-list" aria-label="Logs">
        <h2>
          Matches {logs.waiting > 0 && <small className="muted">{logs.waiting} reports to make</small>}
        </h2>
        <ul ref={list}>
          {logs.logs.map((l) => {
            const found = l.report ? problems(l.report) : [];
            const tone = logTone(l);
            return (
              <li key={l.path} className={`tone-${tone}`}>
                <button type="button" aria-current={l === log ? "true" : undefined} onClick={() => setPicked(l.path)}>
                  <i aria-hidden="true">{MARK[tone]}</i>
                  <b>{logName(l)}</b> <small>{logEvent(l) || when(l.at)}</small>
                  <span>{found[0]?.title ?? (l.problem ? "Can't be read" : !l.report ? "Making the report" : l.report.enabledSeconds <= 0 ? "" : tone === "good" ? "No problems found" : "Couldn't be checked")}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      <Report key={log.path} log={log} logs={logs} onReplay={() => onReplay(log.path)} />
    </div>
  );
}

function Report({ log, logs, onReplay }: { log: LogEntry; logs: LogsState; onReplay: () => void }) {
  const r = log.report;
  const earlier = earlierReports(logs.logs, log);
  const found = r ? problems(r) : [];
  const info = r ? r.check.findings.filter((f) => f.level === "info") : [];
  const volts = (v: number | null) => (v === null ? "–" : `${v.toFixed(1)} V`);
  const amps = (v: number | null) => (v === null ? "–" : `${v.toFixed(0)} A`);
  const motors = r ? [...r.motors].filter((m) => m.avgAmps !== null || m.maxC !== null).sort((a, b) => (b.avgAmps ?? 0) - (a.avgAmps ?? 0)) : [];
  return (
    <section className="report" aria-label="Report">
      <header>
        <h2>
          {logName(log)}{" "}
          <small className="muted">
            {[logEvent(log), when(log.at), r?.battery.name].filter(Boolean).join(" · ")}
          </small>
        </h2>
        <button type="button" className="btn" disabled={!logs.canReplay} title={logs.canReplay ? undefined : "The log viewer isn't installed on this computer"} onClick={onReplay}>
          <kbd>R</kbd> Replay
        </button>
      </header>
      {!r ? (
        <p>{log.problem ? `No report: ${log.problem}` : "The report is being made."}</p>
      ) : r.enabledSeconds <= 0 ? (
        <p>The robot was on for {matchClock(r.logSeconds)} and never enabled, so there is nothing to report.</p>
      ) : (
        <>
          <dl className="report-facts">
            <Fact label="Battery at start" value={volts(r.battery.resting)} />
            <Fact label="Lowest" value={volts(r.battery.min)} />
            <Fact label="After" value={volts(r.battery.after)} />
            <Fact label={r.ampsMeasured ? "Average current" : "Average current, estimated"} value={amps(r.battery.avgAmps)} />
            <Fact label="Brownouts" value={String(r.brownouts.length)} />
            <Fact label="Enabled" value={matchClock(r.enabledSeconds)} />
          </dl>
          <VoltsChart report={r} />
          <div className="report-lists">
            <div>
              <h3>{found.length ? "Worth a look" : r.check.passed.length ? "No problems found" : "Couldn't be checked"}</h3>
              <ul className="findings">
                {found.map((f, i) => (
                  <Finding key={i} f={f} />
                ))}
              </ul>
              {info.length > 0 && (
                <>
                  <h3>Good to know</h3>
                  <ul className="report-notes">
                    {info.map((f, i) => (
                      <li key={i}>
                        <b>{f.title}</b> {f.detail}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {r.check.notChecked.length > 0 && (
                <>
                  <h3>Not checked, so could still be wrong</h3>
                  <ul className="report-notes">
                    {r.check.notChecked.map((n) => (
                      <li key={n.check}>
                        <b>{n.check}</b> {n.why}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
            <div>
              <table className="motors">
                <thead>
                  <tr>
                    <th scope="col">Motor</th>
                    <th scope="col">{motors.some((m) => m.source === "motor") ? "Average" : "Average from battery"}</th>
                    <th scope="col">Usual</th>
                    <th scope="col">Hottest</th>
                  </tr>
                </thead>
                <tbody>
                  {motors.map((m) => (
                    <tr key={m.name}>
                      <th scope="row">{deviceName(m.name)}{m.count > 1 && <small className="muted"> {m.count} motors</small>}</th>
                      <td>{amps(m.avgAmps)}{m.source === "motor" && "*"}</td>
                      <td className="muted">{amps(usualAmps(earlier, m))}</td>
                      <td>{m.maxC === null ? "–" : `${Math.round(m.maxC)} °C`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {motors.some((m) => m.source === "motor") && (
                <p className="report-notes">* Current inside the motor. It took less than this from the battery.</p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

const Finding = ({ f }: { f: LogFinding }) => (
  <li className={`tone-${f.level}`}>
    <b>
      {f.title}
      {f.at !== null && (
        <small>
          {" "}
          {f.at < 0 ? "before the match" : `look at ${matchClock(f.at)}`} (log {f.logAt!.toFixed(1)} s)
        </small>
      )}
    </b>
    <span>{f.detail}</span>
  </li>
);

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div>
    <dt>{label}</dt>
    <dd>{value}</dd>
  </div>
);

/** The team's log viewer in place of the screen. It is served from this computer. */
function Replay({ log, onClose }: { log: LogEntry; onClose: () => void }) {
  const [ready, setReady] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let gone = false;
    fetch("/replay/version.json")
      .then((r) => r.json())
      .then((v: ViewerInfo | null) => {
        // Only the first time: afterwards the viewer keeps the layout people set up.
        if (v && !localStorage.getItem(layoutKey(v))) localStorage.setItem(layoutKey(v), JSON.stringify(firstLayout(v)));
      })
      .catch(() => {})
      .finally(() => {
        if (!gone) setReady(true);
      });
    return () => {
      gone = true;
    };
  }, []);
  return (
    <div className="replay">
      <header>
        <button type="button" className="btn" onClick={onClose}>
          Close replay
        </button>
        <strong>{logName(log)}</strong>
        <span className="muted">Click the timeline to pick a moment. Space plays and pauses.</span>
      </header>
      {ready && <iframe ref={frame} title={`Replay of ${logName(log)}`} src={`/replay/viewer/?log=${encodeURIComponent(replayName(log.path))}`} onLoad={() => frame.current?.focus()} />}
    </div>
  );
}
