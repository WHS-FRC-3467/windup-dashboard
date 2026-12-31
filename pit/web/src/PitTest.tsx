import { canBeHealthy, gradeRun, type PitRun, type PitTestState } from "../../shared/pitTest.ts";
import { moveRow, useSend } from "./send.ts";

const MARK = { good: "✓", warn: "!", bad: "✕", off: "" } as const;

/** Each step of the pit test, while it runs and afterwards. */
export function PitTestPanel({ pit, run }: { pit: PitTestState; run: PitRun | null }) {
  const { error, run: request } = useSend();
  if (!run)
    return (
      <section className="pit-test" aria-label="Pit test">
        <h2>Pit test</h2>
        <p>
          {pit.steps.length
            ? "Put the robot on blocks and clear the mechanisms. On the Driver Station choose Utility and enable, then hold both triggers. Letting go stops everything."
            : "Shown here when the robot is plugged in and its code has a pit test."}
        </p>
        <ol className="test-steps">
          {pit.steps.map((name) => (
            <li key={name} className="tone-off">
              <i aria-hidden="true" /> <b>{name}</b>
            </li>
          ))}
        </ol>
      </section>
    );
  const grade = gradeRun(run, pit.normals);
  return (
    <section className="pit-test" aria-label="Pit test">
      <header>
        <h2>
          Pit test{" "}
          <small className={`tone-${grade.tone}`}>
            {grade.text}
            {run.id === null ? `. ${grade.detail}` : ` at ${new Date(run.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`}
          </small>
        </h2>
        {run.id !== null && (
          <div className="test-actions" onKeyDown={moveRow}>
            <small className="muted">
              {error ?? (pit.healthyRuns ? `Limits from ${pit.healthyRuns} healthy ${pit.healthyRuns === 1 ? "run" : "runs"}` : "Basic checks only until a healthy run is saved")}
            </small>
            {(run.healthy || canBeHealthy(run)) && (
              <button type="button" data-row className="btn" onClick={() => request("PUT", "/api/pit-test/healthy", { id: run.id, healthy: !run.healthy })}>
                {run.healthy ? "Not a healthy run" : "Save as healthy run"}
              </button>
            )}
            {pit.healthyRuns > 0 && (
              <button type="button" data-row className="btn" title="Use after rebuilding a mechanism" onClick={() => request("POST", "/api/pit-test/forget", {})}>
                Reset limits
              </button>
            )}
          </div>
        )}
      </header>
      <ol className="test-steps">
        {grade.steps.map((s, i) => {
          const now = run.id === null && i === run.report.step;
          return (
            <li key={i} className={`tone-${s.tone}`} aria-current={now ? "step" : undefined}>
              <i aria-hidden="true">{now ? "▶" : MARK[s.tone]}</i>
              <div>
                <b>{s.name}</b>
                {s.findings.length ? (
                  <span>
                    {s.findings[0].device} {s.findings[0].text}
                    {s.findings.length > 1 && ` (and ${s.findings.length - 1} more)`}
                  </span>
                ) : (
                  <small>{s.detail}</small>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
