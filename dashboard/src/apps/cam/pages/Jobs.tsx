import { useState } from "react";
import { Link } from "react-router-dom";
import type { JobDto } from "../../../../../src/apps/cam/types";
import { Badge, ErrorBox, Loading, PageHeader, useApi } from "../../../components";
import { fmtDateTime } from "../../../format";
import { API, bytes, duration, exportLabel, MODE_LABEL, WithCam } from "../shared";

/** Every generated job, newest first. */
export function CamJobsPage() {
  const { data, error, loading, reload } = useApi<JobDto[]>(`${API}/jobs?limit=100`);
  const [q, setQ] = useState("");
  const t = q.trim().toLowerCase();
  const jobs = (data ?? []).filter((j) => !t || [j.name, j.machineName, j.material, j.createdByName, ...j.parts.map((p) => p.name)].some((s) => s && s.toLowerCase().includes(t)));
  return (
    <>
      <PageHeader title="History">
        <Link className="btn btn-small btn-primary" to="/cam/new">
          New job
        </Link>
      </PageHeader>
      <WithCam>
        {(meta) => (
          <>
            <p className="muted small">
              Stored files use {bytes(meta.storage.usedBytes)} of {bytes(meta.storage.limitBytes)}. When that fills up, the oldest files are removed first; the job stays listed and can be
              generated again while its parts are still stored.
            </p>
            <div className="toolbar">
              <label className="inline-field">
                Search
                <input type="search" value={q} placeholder="Job, part, machine, person…" onChange={(e) => setQ(e.target.value)} />
              </label>
            </div>
            {error && <ErrorBox message={error} onRetry={reload} />}
            {loading && !data ? (
              <Loading />
            ) : jobs.length === 0 && !error ? (
              <div className="empty">{data?.length ? "Nothing matches." : "No jobs yet. Make one under New job."}</div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Job</th>
                      <th scope="col">Made</th>
                      <th scope="col">Machine</th>
                      <th scope="col">Material</th>
                      <th scope="col">Output</th>
                      <th scope="col">Run time</th>
                      <th scope="col">Files</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.map((j) => {
                      const programs = j.files.filter((f) => f.kind === "gcode");
                      const kept = programs.filter((f) => f.hasFile).length;
                      return (
                        <tr key={j.id}>
                          <th scope="row">
                            <Link to={`/cam/jobs/${encodeURIComponent(j.id)}`}>{j.name}</Link>
                            <span className="muted small block">
                              {MODE_LABEL[j.mode]} · {j.parts.length === 1 ? "1 part" : `${j.parts.length} parts`}
                              {j.source === "claude" && (
                                <>
                                  {" "}
                                  <Badge tone="info" title="Made through the Claude connector">
                                    Claude
                                  </Badge>
                                </>
                              )}
                            </span>
                          </th>
                          <td>
                            {fmtDateTime(j.createdAt)}
                            <span className="muted small block">{j.createdByName}</span>
                          </td>
                          <td>{j.machineName ?? "—"}</td>
                          <td>{j.material ?? "—"}</td>
                          <td>
                            {j.outputUnits === "mm" ? "mm" : "inches"}
                            <span className="muted small block">{exportLabel(j)}</span>
                          </td>
                          <td>{duration(j.cycleTimeSeconds) || "—"}</td>
                          <td>
                            {kept === programs.length ? (
                              `${programs.length}`
                            ) : (
                              <Badge tone="warn" title="Removed to free space. Open the job to generate it again.">
                                {kept === 0 ? "File removed" : `${kept} of ${programs.length} kept`}
                              </Badge>
                            )}
                            {j.warnings.length > 0 && (
                              <span className="muted small block">
                                {j.warnings.length} note{j.warnings.length === 1 ? "" : "s"}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </WithCam>
    </>
  );
}
