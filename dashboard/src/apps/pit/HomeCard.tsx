import type { MyShift, PitOverview } from "../../../../src/apps/pit/types";
import { currentShifts } from "../../../../pit/shared/online";
import { Loading, useApi } from "../../components";
import { fmtDate, fmtTime, relative } from "../../format";
import { timeRange } from "./logic";

const names = (people: { name: string }[]) => people.map((p) => p.name).join(", ") || "nobody";

/** Hub home tile (staff): who is in the pit, and what it last said about the robot. */
export function PitHomeCard() {
  const { data, error, loading } = useApi<PitOverview>("/api/pit/overview");
  if (loading && !data) return <Loading />;
  if (error) return <p className="muted small">Couldn't load the pit: {error}</p>;
  const { on, next } = currentShifts(data!.shifts, Date.now());
  return (
    <ul className="home-list">
      <li className="small">{data!.status ? `Robot: ${data!.status.robot.text} (${relative(data!.seenAt!)})` : "No pit computer connected yet"}</li>
      {on.map((s) => (
        <li key={s.id} className="small">
          On shift: {names(s.people)}
        </li>
      ))}
      {!on.length && next[0] && (
        <li className="small">
          Next shift {fmtDate(next[0].startAt)}, {fmtTime(next[0].startAt)}: {names(next.flatMap((s) => s.people))}
        </li>
      )}
      {!on.length && !next.length && <li className="small muted">No shifts coming up</li>}
    </ul>
  );
}

/** Student home tile: my next pit shifts. */
export function PitStudentHomeCard() {
  const { data, error, loading } = useApi<MyShift[]>("/api/pit/my");
  if (loading && !data) return <Loading />;
  if (error) return <p className="muted small">Couldn't load your shifts: {error}</p>;
  if (!data?.length) return <p className="muted small">You have no pit shifts coming up.</p>;
  return (
    <ul className="home-list">
      {data.slice(0, 3).map((s) => (
        <li key={s.id} className="small">
          {fmtDate(s.startAt)}, {timeRange(s)}
          {s.label && <span className="muted"> · {s.label}</span>}
        </li>
      ))}
    </ul>
  );
}
