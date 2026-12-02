import { useState } from "react";
import type { JobDto } from "../../../../src/apps/cam/types";
import { ErrorBox, Loading, useApi } from "../../components";
import { API } from "./shared";

type View = "toolpath" | "removal" | "diff";

const VIEWS: { id: View; label: string; note: string }[] = [
  { id: "toolpath", label: "Toolpath", note: "Top view of the tool-center path. Blue: rapids. Orange: cuts (green: the exterior file). Magenta: ramps. Red: straight plunges. Yellow: tabs. Cyan: skim pass." },
  { id: "removal", label: "Material removal", note: "What the program actually cuts, simulated. Light: uncut stock. Blue: partly cut. Near black: cut through." },
  { id: "diff", label: "Compare with the DXF", note: "Red: material removed inside the part. Yellow: material left in a hole or pocket (a contoured pocket's slug is yellow by design)." },
];

interface Review {
  units: "inch" | "mm";
  summary: {
    warnings?: string[];
    deepest_z?: number;
    tab_moves?: number;
    skim_depth?: number | null;
    travel_outside_envelope?: number | null;
    diff?: { worst_over_cut: number; over_cut_area: number };
    uncut_edges?: { feature: string; part: string; longest_uncut: number; uncut_stretches: number }[];
    operations?: { name: string; part: string | null; file: string; deepest_z: number; cut_feeds: number[]; straight_plunges: number }[];
  };
}

/**
 * Pictures and numbers for checking a job before it is run. They are drawn by the generator
 * from the stored program text, the same ones the Claude connector's cam_render_job returns.
 */
export function JobReview({ job }: { job: JobDto }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("toolpath");
  const [program, setProgram] = useState<"all" | "interior" | "exterior">("all");
  const [failed, setFailed] = useState<string | null>(null);
  const review = useApi<Review>(open ? `${API}/jobs/${encodeURIComponent(job.id)}/review` : null);
  const hasFiles = job.files.some((f) => f.kind === "gcode" && f.hasFile);
  const current = VIEWS.find((v) => v.id === view)!;
  const u = review.data?.units === "mm" ? "mm" : "in";
  const s = review.data?.summary;

  return (
    <section className="card">
      <h2>Review</h2>
      {!hasFiles ? (
        <p className="muted small">The program was removed to free space. Generate the job again to review it.</p>
      ) : !open ? (
        <p>
          <button type="button" className="btn btn-small btn-primary" onClick={() => setOpen(true)}>
            Show the toolpath and checks
          </button>{" "}
          <span className="muted small">Drawn from the stored program, so it shows what the machine will run.</span>
        </p>
      ) : (
        <>
          <div className="toolbar" role="group" aria-label="View">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" className={`btn btn-small${view === v.id ? " btn-primary" : ""}`} aria-pressed={view === v.id} onClick={() => (setView(v.id), setFailed(null))}>
                {v.label}
              </button>
            ))}
            {job.split && view !== "diff" && (
              <label className="inline-field">
                File
                <select value={program} onChange={(e) => (setProgram(e.target.value as typeof program), setFailed(null))}>
                  <option value="all">Both</option>
                  <option value="interior">1: interior</option>
                  <option value="exterior">2: exterior</option>
                </select>
              </label>
            )}
          </div>
          <p className="muted small">{current.note}</p>
          {failed ? (
            <ErrorBox message={failed} />
          ) : (
            <img
              className="cam-render"
              key={`${view}-${program}`}
              alt={`${current.label} of ${job.name}`}
              src={`${API}/jobs/${encodeURIComponent(job.id)}/render?view=${view}&program=${view === "diff" ? "all" : program}`}
              onError={() => setFailed("This view could not be drawn. If a part's DXF was removed to free space, the comparison is not available.")}
            />
          )}

          <h3>Checks</h3>
          {review.loading && !review.data ? (
            <Loading label="Simulating…" />
          ) : review.error ? (
            <ErrorBox message={review.error} onRetry={review.reload} />
          ) : s ? (
            <>
              {(s.warnings ?? []).length > 0 ? (
                <div className="alert alert-warn" role="alert">
                  <ul>
                    {s.warnings!.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="small">No warnings from the generator or the comparison.</p>
              )}
              <dl className="cam-facts">
                <dt>Deepest cut</dt>
                <dd>
                  Z {s.deepest_z} {u} (Z 0 is the sacrifice board)
                </dd>
                <dt>Removed inside the part</dt>
                <dd>{s.diff && s.diff.over_cut_area > 0 ? `${s.diff.over_cut_area} ${u}², up to ${s.diff.worst_over_cut} ${u} deep` : "none"}</dd>
                <dt>Edges not cut through</dt>
                <dd>
                  {(s.uncut_edges ?? []).length === 0
                    ? "none (tabs were removed, or there are none)"
                    : s.uncut_edges!.map((g) => `${g.part} ${g.feature}: ${g.uncut_stretches} stretch${g.uncut_stretches === 1 ? "" : "es"}, longest ${g.longest_uncut} ${u}`).join("; ")}
                </dd>
                {s.skim_depth != null && (
                  <>
                    <dt>Skim pass</dt>
                    <dd>
                      {s.skim_depth} {u} deep
                    </dd>
                  </>
                )}
                {s.travel_outside_envelope != null && s.travel_outside_envelope > 0 && (
                  <>
                    <dt>Outside the machine envelope</dt>
                    <dd>
                      by up to {s.travel_outside_envelope} {u} (the tool center runs one radius outside the part at the work zero)
                    </dd>
                  </>
                )}
              </dl>
              <p className="muted small">These checks compare the program with the drawing. They do not check work holding, the work zero, the tool in the spindle or the stock on the table.</p>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
