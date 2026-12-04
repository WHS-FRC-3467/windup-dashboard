/** Small pieces shared by the Windup CAM pages. */
import type { ReactNode } from "react";
import type { CamMeta, JobDto } from "../../../../src/apps/cam/types";
import { ErrorBox, Loading, useApi } from "../../components";

export const API = "/api/cam";

/** Render children once /meta has loaded. When the CAM service is not set up, say so instead. */
export function WithCam({ children }: { children: (meta: CamMeta, reload: () => void) => ReactNode }) {
  const { data, error, loading, reload } = useApi<CamMeta>(`${API}/meta`);
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  if (!data.ready) return <NotSetUp meta={data} />;
  return <>{children(data, reload)}</>;
}

export function NotSetUp({ meta }: { meta: CamMeta }) {
  return (
    <div className="alert alert-warn" role="status">
      <div>
        <strong>Windup CAM is not set up yet.</strong>
        {meta.missing.length > 0 ? (
          <>
            <p className="small">Still missing:</p>
            <ul className="small">
              {meta.missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
            <p className="small">The steps are in docs/CAM_PLAN.md ("Switching it on").</p>
          </>
        ) : (
          <p className="small">Ask an admin to finish the setup.</p>
        )}
      </div>
    </div>
  );
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function duration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "";
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** A length stored in inches, shown in the job's own output units. */
export function len(inches: number | null | undefined, units: "inch" | "mm"): string {
  if (inches === null || inches === undefined || !Number.isFinite(inches)) return "";
  return units === "mm" ? `${(inches * 25.4).toFixed(2)} mm` : `${inches.toFixed(3)} in`;
}

export const MODE_LABEL: Record<JobDto["mode"], string> = { "2d": "Flat plate", "2.5d": "2.5D part", tube: "Tube" };
export const ROLE_LABEL: Record<string, string> = { single: "Program", interior: "File 1: interior", exterior: "File 2: exterior" };

/** Tabs and inside cutouts as the generator used them; null for jobs from older engines. */
export function cuttingLabel(resolved: unknown): string | null {
  const r = (resolved ?? {}) as { tabs?: unknown; cutouts?: unknown };
  if (typeof r.tabs !== "boolean" && typeof r.cutouts !== "string") return null;
  const cutouts = { auto: "cutouts by size", clear: "all cutouts cleared", contour: "all cutouts outlined" }[String(r.cutouts)];
  return [typeof r.tabs === "boolean" ? (r.tabs ? "Tabs" : "No tabs") : null, cutouts].filter(Boolean).join(" · ");
}

export function exportLabel(job: JobDto): string {
  if (!job.split) return "One file";
  return job.skim ? "Split, with skim pass" : "Split";
}
