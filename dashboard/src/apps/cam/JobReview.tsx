import { useEffect, useState } from "react";
import type { CamMeta, JobDto } from "../../../../src/apps/cam/types";
import { api, errorMessage } from "../../api";
import { ErrorBox, Loading } from "../../components";
import { callEngine, onEngineProgress } from "./engine";
import { API } from "./shared";

type View = "toolpath" | "removal" | "diff";

const VIEWS: { id: View; label: string; note: string }[] = [
  { id: "toolpath", label: "Toolpath", note: "Top view of the tool-center path. Blue: rapids. Orange: cuts (green: the exterior file). Magenta: ramps. Red: straight plunges. Yellow: tabs. Cyan: skim pass." },
  { id: "removal", label: "Material removal", note: "What the program actually cuts, simulated. Light: uncut stock. Blue: partly cut. Near black: cut through." },
  { id: "diff", label: "Compare with the DXF", note: "Red: material removed inside the part. Yellow: material left in a hole or pocket (a contoured pocket's slug is yellow by design)." },
];

interface Summary {
  warnings?: string[];
  deepest_z?: number;
  tab_moves?: number;
  skim_depth?: number | null;
  travel_outside_envelope?: number | null;
  diff?: { worst_over_cut: number; over_cut_area: number };
  uncut_edges?: { feature: string; part: string; longest_uncut: number; uncut_stretches: number }[];
}

interface Review {
  units: "inch" | "mm";
  summary: Summary;
}

interface EngineRender {
  ok: boolean;
  error?: string;
  units: "inch" | "mm";
  images: { view: View; png_base64: string }[];
  summary: Summary;
}

/**
 * Pictures and numbers for checking a job before it is run, drawn by the generator from the
 * stored program text. With the windup-cam service they come from the server (the same ones
 * the Claude connector's cam_render_job returns); in browser mode this tab's engine draws
 * them from the same stored text.
 */
export function JobReview({ job, meta }: { job: JobDto; meta: CamMeta }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("toolpath");
  const [program, setProgram] = useState<"all" | "interior" | "exterior">("all");
  const [picture, setPicture] = useState<{ key: string; src: string } | null>(null);
  const [pictureError, setPictureError] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [tick, setTick] = useState(0);
  const browser = meta.mode === "browser" && !!meta.engine;
  const hasFiles = job.files.some((f) => f.kind === "gcode" && f.hasFile);
  const current = VIEWS.find((v) => v.id === view)!;
  const shownProgram = view === "diff" ? "all" : program;
  const key = `${view}-${shownProgram}`;
  const jobPath = `${API}/jobs/${encodeURIComponent(job.id)}`;

  useEffect(() => (browser ? onEngineProgress(setProgress) : undefined), [browser]);

  // The checks: always from the diff of the whole job.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setReviewError(null);
    (async () => {
      try {
        if (!browser) {
          const out = await api<Review>(`${jobPath}/review`);
          if (live) setReview(out);
          return;
        }
        const { request } = await api<{ request: unknown }>(`${jobPath}/render-request?views=diff`);
        const out = await callEngine<EngineRender>(meta.engine!, "render", request);
        if (!out.ok) throw new Error(out.error ?? "The checks could not be run.");
        if (live) setReview({ units: out.units, summary: out.summary });
      } catch (e) {
        if (live) setReviewError(errorMessage(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [open, browser, jobPath, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  // The picture for the chosen view.
  useEffect(() => {
    if (!open) return;
    setPictureError(null);
    if (!browser) {
      setPicture({ key, src: `${jobPath}/render?view=${view}&program=${shownProgram}` });
      return;
    }
    let live = true;
    setPicture(null);
    (async () => {
      try {
        const { request } = await api<{ request: unknown }>(`${jobPath}/render-request?views=${view}&program=${shownProgram}`);
        const out = await callEngine<EngineRender>(meta.engine!, "render", request);
        if (!out.ok || !out.images[0]) throw new Error(out.error ?? "This view could not be drawn.");
        if (live) setPicture({ key, src: `data:image/png;base64,${out.images[0].png_base64}` });
      } catch (e) {
        if (live) setPictureError(errorMessage(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [open, browser, jobPath, key]); // eslint-disable-line react-hooks/exhaustive-deps

  const u = review?.units === "mm" ? "mm" : "in";
  const s = review?.summary;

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
          <span className="muted small">Drawn from the stored program, so it shows what the machine will run{browser ? ". The drawing is done on this computer." : "."}</span>
        </p>
      ) : (
        <>
          <div className="toolbar" role="group" aria-label="View">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" className={`btn btn-small${view === v.id ? " btn-primary" : ""}`} aria-pressed={view === v.id} onClick={() => setView(v.id)}>
                {v.label}
              </button>
            ))}
            {job.split && view !== "diff" && (
              <label className="inline-field">
                File
                <select value={program} onChange={(e) => setProgram(e.target.value as typeof program)}>
                  <option value="all">Both</option>
                  <option value="interior">1: interior</option>
                  <option value="exterior">2: exterior</option>
                </select>
              </label>
            )}
          </div>
          <p className="muted small">{current.note}</p>
          {pictureError ? (
            <ErrorBox message={pictureError} />
          ) : picture && picture.key === key ? (
            <img
              className="cam-render"
              alt={`${current.label} of ${job.name}`}
              src={picture.src}
              onError={() => setPictureError("This view could not be drawn. If a part's DXF was removed to free space, the comparison is not available.")}
            />
          ) : (
            <Loading label={progress || "Drawing…"} />
          )}

          <h3>Checks</h3>
          {reviewError ? (
            <ErrorBox message={reviewError} onRetry={() => setTick((t) => t + 1)} />
          ) : !s ? (
            <Loading label={progress || "Simulating…"} />
          ) : (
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
          )}
        </>
      )}
    </section>
  );
}
