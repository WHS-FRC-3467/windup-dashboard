/** Which apps, tabs and pages the signed-in person sees. Pure, so tests can import it. */
import type { Audience } from "./types";

interface Viewer {
  kind: "staff" | "student";
  role: string;
  apps: string[];
}

export function audienceAllows(viewer: Viewer, audience: Audience | undefined): boolean {
  const a = audience ?? "staff";
  return a === "all" || a === viewer.kind;
}

/** Apps switched on in config that have something for this viewer. */
export function visibleApps<T extends { id: string; studentHome?: string }>(viewer: Viewer, apps: readonly T[]): T[] {
  return apps.filter((a) => viewer.apps.includes(a.id) && (viewer.kind === "staff" || !!a.studentHome));
}

export function homeFor(viewer: Viewer, app: { home: string; studentHome?: string }): string {
  return viewer.kind === "student" ? (app.studentHome ?? "/") : app.home;
}
