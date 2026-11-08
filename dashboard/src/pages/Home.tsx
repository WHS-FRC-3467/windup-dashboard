import { Link } from "react-router-dom";
import { APPS } from "../apps/index";
import { useMe } from "../components";

/** Windup Dashboard home: one tile per app, each with a short live summary. */
export function HomePage() {
  const me = useMe();
  const first = (me.name ?? "").split(" ")[0];
  return (
    <>
      <div className="page-header">
        <h2>{first ? `Welcome, ${first}` : "Welcome"}</h2>
      </div>
      <div className="app-tiles">
        {APPS.map((a) => (
          <section key={a.id} className="card app-tile" aria-labelledby={`tile-${a.id}`}>
            <h3 id={`tile-${a.id}`}>
              <Link to={a.home}>{a.name}</Link>
            </h3>
            <p className="muted">{a.description}</p>
            {a.HomeCard && (
              <div className="app-tile-body">
                <a.HomeCard />
              </div>
            )}
            <div className="app-tile-actions">
              <Link className="btn btn-primary btn-small" to={a.home}>
                Open {a.name}
              </Link>
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
