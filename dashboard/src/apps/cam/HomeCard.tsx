import { Link } from "react-router-dom";
import type { CamMeta, JobDto } from "../../../../src/apps/cam/types";
import { Loading, useApi } from "../../components";
import { relative } from "../../format";
import { API } from "./shared";

/** Hub home tile (staff): the latest jobs. */
export function CamHomeCard() {
  const meta = useApi<CamMeta>(`${API}/meta`);
  const jobs = useApi<JobDto[]>(meta.data?.ready ? `${API}/jobs?limit=3` : null);
  if (meta.loading && !meta.data) return <Loading />;
  if (meta.error) return <p className="muted small">Couldn't load CAM: {meta.error}</p>;
  if (!meta.data?.ready) return <p className="muted small">Not set up yet.</p>;
  if (jobs.loading && !jobs.data) return <Loading />;
  if (jobs.error) return <p className="muted small">Couldn't load jobs: {jobs.error}</p>;
  if (!jobs.data?.length)
    return (
      <p className="muted small">
        No jobs yet. <Link to="/cam/new">Make G-code from a DXF →</Link>
      </p>
    );
  return (
    <ul className="home-list">
      {jobs.data.map((j) => (
        <li key={j.id} className="small">
          <Link to={`/cam/jobs/${encodeURIComponent(j.id)}`}>{j.name}</Link> <span className="muted">· {relative(j.createdAt)}</span>
        </li>
      ))}
    </ul>
  );
}
