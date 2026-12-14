import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { CamMeta, JobDto, JobResult } from "../../../../../src/apps/cam/types";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDateTime } from "../../../format";
import { API, bytes, cuttingLabel, duration, exportLabel, len, MODE_LABEL, ROLE_LABEL, WithCam } from "../shared";
import { JobReview } from "../JobReview";
import { callEngine } from "../engine";

/** One job: what it was made from, its files, and what the generator changed or warned about. */
export function CamJobPage() {
  const { id = "" } = useParams();
  return (
    <WithCam>
      {(meta) => <JobView id={id} meta={meta} />}
    </WithCam>
  );
}

function JobView({ id, meta }: { id: string; meta: CamMeta }) {
  const { data: job, error, loading, reload } = useApi<JobDto>(`${API}/jobs/${encodeURIComponent(id)}`);
  const flash = useFlash();
  const nav = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);

  if (loading && !job) return <Loading />;
  if (error && !job) return <ErrorBox message={error} onRetry={reload} />;
  if (!job) return null;

  const programs = job.files.filter((f) => f.kind === "gcode");
  const kept = programs.filter((f) => f.hasFile);
  const s = (job.settings.resolved ?? {}) as Record<string, number | string | undefined>;
  const u = job.outputUnits;
  const cutting = cuttingLabel(job.settings.resolved);
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);

  async function regenerate() {
    setBusy("regen");
    try {
      let out: JobResult;
      if (meta.mode === "browser" && meta.engine) {
        // The server prepares the request, this browser generates, the server stores the result.
        const prep = await api<{ input: unknown; request: unknown }>(`${API}/jobs/${encodeURIComponent(job!.id)}/prepare`, { method: "POST" });
        const result = await callEngine<{ ok: boolean; error?: string }>(meta.engine, "generate", prep.request);
        if (!result.ok) throw new Error(result.error ?? "Generation failed.");
        out = await api<JobResult>(`${API}/jobs/store`, { method: "POST", body: { input: prep.input, result, engineVersion: meta.engine.version } });
      } else {
        out = await api<JobResult>(`${API}/jobs/${encodeURIComponent(job!.id)}/regenerate`, { method: "POST" });
      }
      nav(`/cam/jobs/${encodeURIComponent(out.job.id)}`);
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function toDrive(fileId: string) {
    setBusy(fileId);
    try {
      const out = await api<{ filename: string }>(`${API}/files/${encodeURIComponent(fileId)}/drive`, { method: "POST" });
      flash.show("good", `Saved ${out.filename} to Google Drive.`);
      reload();
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader title={job.name}>
        <Link className="btn btn-small" to="/cam/jobs">
          All jobs
        </Link>
        {job.canRegenerate && (
          <Link className="btn btn-small" to={`/cam/new?${job.parts.map((p) => `part=${encodeURIComponent(p.partId)}`).join("&")}`}>
            Open parts in a new job
          </Link>
        )}
      </PageHeader>
      {flash.node}
      {job.source === "claude" && (
        <div className="alert alert-warn" role="note">
          <span>
            <strong>Made through the Claude connector</strong> by {job.createdByName}. Nobody previewed this toolpath in the wizard. Check it before running it on the machine.
          </span>
        </div>
      )}

      <section className="card">
        <h2>Job</h2>
        <dl className="cam-facts">
          <dt>Made</dt>
          <dd>
            {fmtDateTime(job.createdAt)} by {job.createdByName}
          </dd>
          <dt>Kind</dt>
          <dd>{MODE_LABEL[job.mode]}</dd>
          <dt>Generated</dt>
          <dd>{job.engine === "browser" ? "in the maker's browser, then stored here" : "by the CAM service"}</dd>
          <dt>Machine</dt>
          <dd>{job.machineName ?? "—"}</dd>
          <dt>Material</dt>
          <dd>
            {job.material ?? "—"}
            {num(s.thickness) !== undefined && <>, {len(num(s.thickness), u)} thick</>}
          </dd>
          <dt>Tool</dt>
          <dd>{num(s.tool_diameter) !== undefined ? `${len(num(s.tool_diameter), u)} end mill` : "—"}</dd>
          <dt>Speeds</dt>
          <dd>
            {s.spindle_speed ?? "—"} RPM
            {num(s.feed_rate) !== undefined && <>, feed {u === "mm" ? `${Math.round(num(s.feed_rate)! * 25.4)} mm/min` : `${num(s.feed_rate)} in/min`}</>}
          </dd>
          {cutting && (
            <>
              <dt>Cutting</dt>
              <dd>{cutting}</dd>
            </>
          )}
          <dt>Output</dt>
          <dd>
            {u === "mm" ? "Millimeters (G21)" : "Inches (G20)"} · {exportLabel(job)}
          </dd>
          {job.stock && (
            <>
              <dt>Stock</dt>
              <dd>
                {len(job.stock.width, u)} × {len(job.stock.height, u)}
              </dd>
            </>
          )}
          <dt>Run time</dt>
          <dd>{duration(job.cycleTimeSeconds) || "—"} (estimate)</dd>
        </dl>
      </section>

      {job.warnings.length > 0 && (
        <section className="card">
          <h2>Notes from the generator</h2>
          <p className="muted small">Settings it changed to suit this part. They are also written at the end of the program.</p>
          <ul>
            {job.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </section>
      )}

      <JobReview job={job} meta={meta} />

      <section className="card">
        <h2>Files</h2>
        {job.split && kept.length > 1 && <p className="muted small">Run them in order with the same work zero. Do not re-zero between them.</p>}
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Size</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {programs.map((f) => (
                <tr key={f.id}>
                  <th scope="row">
                    <span className="mono cam-file">{f.filename}</span>
                    <span className="muted small block">
                      {ROLE_LABEL[f.role] ?? f.role}
                      {f.savedToDrive && (
                        <>
                          {" "}
                          <Badge tone="good">In Drive</Badge>
                        </>
                      )}
                    </span>
                  </th>
                  <td>
                    {bytes(f.bytes)}
                    {f.totalLines !== null && <span className="muted small block">{f.totalLines} lines</span>}
                  </td>
                  <td className="cam-actions">
                    {f.hasFile ? (
                      <>
                        <a className="btn btn-small btn-primary" href={`${API}/files/${encodeURIComponent(f.id)}`}>
                          Download
                        </a>
                        <a className="btn btn-small" href={`${API}/files/${encodeURIComponent(f.id)}?inline=1`} target="_blank" rel="noopener">
                          View
                        </a>
                        {meta.driveEnabled && (
                          <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => toDrive(f.id)}>
                            {busy === f.id ? "Saving…" : f.savedToDrive ? "Save to Drive again" : "Save to Drive"}
                          </button>
                        )}
                      </>
                    ) : (
                      <Badge tone="warn">File removed to free space</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="cam-actions">
          {kept.length > 1 && (
            <a className="btn btn-small" href={`${API}/jobs/${encodeURIComponent(job.id)}/zip`}>
              Download both as a zip
            </a>
          )}
          {job.canRegenerate ? (
            <button type="button" className="btn btn-small" disabled={busy !== null} onClick={regenerate}>
              {busy === "regen" ? "Generating…" : "Generate again with the same settings"}
            </button>
          ) : (
            <span className="muted small">A part of this job no longer has its DXF, so it can't be generated again.</span>
          )}
        </p>
        {job.canRegenerate && <p className="muted small">Generating again makes a new job with the current team CAM config; this one is kept.</p>}
      </section>

      <section className="card">
        <h2>Parts</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Part</th>
                <th scope="col">Position</th>
                <th scope="col">Rotation</th>
                <th scope="col">DXF</th>
              </tr>
            </thead>
            <tbody>
              {job.parts.map((p, i) => (
                <tr key={i}>
                  <th scope="row">{p.name}</th>
                  <td>
                    X {len(p.placeX, u)}, Y {len(p.placeY, u)}
                    {p.mirror && <span className="muted small block">flipped over</span>}
                  </td>
                  <td>{p.rotation}°</td>
                  <td>
                    {p.hasFile ? (
                      <a href={`${API}/parts/${encodeURIComponent(p.partId)}/dxf`}>Download</a>
                    ) : (
                      <Badge tone="warn">Removed</Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
