import { Link } from "react-router-dom";
import { APPS } from "../apps/index";
import { homeFor, visibleApps } from "../apps/visible";
import { useMe } from "../components";

/** Windup Dashboard home: one tile per app, each with a short live summary (mentor or student view). */
export function HomePage() {
  const me = useMe();
  const first = (me.name ?? "").split(" ")[0];
  const student = me.kind === "student";
  const apps = visibleApps(me, APPS);
  return (
    <>
      <div className="page-header">
        <h2>{first ? `Welcome, ${first}` : "Welcome"}</h2>
      </div>
      {apps.length === 0 && <p className="muted">There's nothing here for you yet.</p>}
      <div className="app-tiles">
        {apps.map((a) => {
          const Card = student ? a.StudentHomeCard : a.HomeCard;
          const to = homeFor(me, a);
          return (
            <section key={a.id} className="card app-tile" aria-labelledby={`tile-${a.id}`}>
              <h3 id={`tile-${a.id}`}>
                <Link to={to}>{a.name}</Link>
              </h3>
              <p className="muted">{a.description}</p>
              {Card && (
                <div className="app-tile-body">
                  <Card />
                </div>
              )}
              {to !== "/" && (
                <div className="app-tile-actions">
                  <Link className="btn btn-primary btn-small" to={to}>
                    Open {a.name}
                  </Link>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}
