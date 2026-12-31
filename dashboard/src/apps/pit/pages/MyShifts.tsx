import type { MyShift } from "../../../../../src/apps/pit/types";
import { ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { byDay, timeRange } from "../logic";

/** A student's own pit shifts. */
export function MyPitShiftsPage() {
  const { data, error, loading, reload } = useApi<MyShift[]>("/api/pit/my");
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox message={error ?? "Couldn't load your shifts."} onRetry={reload} />;
  return (
    <>
      <PageHeader title="My pit shifts" />
      {!data.length && <p className="muted">You have no pit shifts coming up.</p>}
      {byDay(data).map((d) => (
        <section key={d.day} className="card" aria-labelledby={`day-${d.day}`}>
          <h2 id={`day-${d.day}`}>{d.label}</h2>
          <ul className="home-list">
            {d.shifts.map((s) => (
              <li key={s.id}>
                <strong>{timeRange(s)}</strong>
                {s.label && ` · ${s.label}`}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
