import { useEffect } from "react";
import { Link } from "react-router";
import type { PitOverview, PitShift } from "../../../../../src/apps/pit/types";
import { currentShifts } from "../../../../../pit/shared/online";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useIsAdmin, type Tone } from "../../../components";
import { fmtDate, fmtTime, relative } from "../../../format";
import { QUIET_MS, timeRange } from "../logic";

const TONE: Record<string, Tone> = { good: "good", warn: "warn", bad: "bad", off: "neutral" };

/** How the pit is doing, for people who aren't in it. Read-only. */
export function PitStatusPage() {
  const { data, error, loading, reload } = useApi<PitOverview>("/api/pit/overview");
  const admin = useIsAdmin();
  useEffect(() => {
    const t = window.setInterval(() => document.visibilityState === "visible" && reload(), 60_000);
    return () => window.clearInterval(t);
  }, [reload]);
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox message={error ?? "Couldn't load the pit."} onRetry={reload} />;

  const now = Date.now();
  const { status: s, seenAt } = data;
  const quiet = seenAt === null || now - seenAt > QUIET_MS;
  const { on, next } = currentShifts(data.shifts, now);
  return (
    <>
      <PageHeader title="Pit status">
        <button type="button" className="btn btn-small" onClick={reload}>
          Refresh
        </button>
      </PageHeader>
      {error && <ErrorBox message={error} onRetry={reload} />}
      {!s ? (
        <p className="alert alert-warn">No pit computer has connected yet. {admin && <Link to="/pit/setup">Connect one</Link>}</p>
      ) : (
        <section className="card" aria-labelledby="pit-now">
          <h2 id="pit-now">
            {quiet ? "Last report" : "Now"} <Badge tone={quiet ? "warn" : "good"}>{relative(seenAt!, now)}</Badge>
          </h2>
          {quiet && <p className="muted small">The pit computer is off or has no internet, so this may be out of date.</p>}
          <dl className="facts">
            <div>
              <dt>Robot</dt>
              <dd>
                <Badge tone={quiet ? "neutral" : TONE[s.robot.tone]}>{s.robot.text}</Badge>
              </dd>
            </div>
            <div>
              <dt>Next match</dt>
              <dd>
                {s.nextMatch ? `${s.nextMatch.name}${s.nextMatch.side ? `, ${s.nextMatch.side}` : ""}` : "None coming up"}
                {s.nextMatch?.startAt && <span className="muted small block">Starts about {fmtTime(s.nextMatch.startAt)}</span>}
              </dd>
            </div>
            <div>
              <dt>{s.checklist.label} checklist</dt>
              <dd>
                {s.checklist.done} of {s.checklist.total} done
              </dd>
            </div>
            <div>
              <dt>Battery</dt>
              <dd>
                {s.battery.inRobot ? `${s.battery.inRobot} in the robot` : "Not known"}
                <span className="muted small block">{s.battery.next ? `Use next: ${s.battery.next}` : "None charging"}</span>
              </dd>
            </div>
            <div>
              <dt>Pit test</dt>
              <dd>
                {s.pitTest ? s.pitTest.text : "Not run yet"}
                {s.pitTest && (
                  <span className="muted small block">
                    {s.pitTest.detail} · {relative(s.pitTest.at, now)}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>Borrowed from us</dt>
              <dd>
                {s.loans.out + s.loans.needed} out{s.loans.needed > 0 && `, ${s.loans.needed} needed back`}
              </dd>
            </div>
          </dl>
        </section>
      )}
      <section className="card" aria-labelledby="pit-shifts-now">
        <h2 id="pit-shifts-now">On shift</h2>
        {on.length ? on.map((x) => <ShiftLine key={x.id} shift={x} />) : <p className="muted">Nobody is on shift now.</p>}
        {next.length > 0 && (
          <>
            <h3>
              Next: {fmtDate(next[0].startAt)}, {fmtTime(next[0].startAt)}
            </h3>
            {next.map((x) => (
              <ShiftLine key={x.id} shift={x} />
            ))}
          </>
        )}
      </section>
      {data.calls.length > 0 && (
        <section className="card" aria-labelledby="pit-calls">
          <h2 id="pit-calls">Called to the pit today</h2>
          <ul className="home-list">
            {data.calls.map((c) => (
              <li key={c.id}>
                {c.name} <span className="muted">· {fmtTime(c.at)}</span> {c.ok === false && <Badge tone="bad">Not sent</Badge>}
                {c.ok === null && <Badge tone="warn">Not confirmed</Badge>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function ShiftLine({ shift: s }: { shift: PitShift }) {
  return (
    <p>
      <strong>{timeRange(s)}</strong>
      {s.label && ` · ${s.label}`}: {s.people.map((p) => p.name).join(", ") || <span className="muted">nobody yet</span>}
    </p>
  );
}
