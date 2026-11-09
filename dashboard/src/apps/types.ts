/**
 * Dashboard side of the Windup Dashboard app contract (server side: src/apps/types.ts).
 * Each app lives in dashboard/src/apps/<id>/ and exports one DashboardApp; the shell
 * (App.tsx) draws the hub home tiles, the app switcher, the app's tabs and its routes.
 */
import type { ComponentType, ReactElement } from "react";

/** Who sees a page or tab: mentors (Google sign-in), students (Slack sign-in) or both. Default "staff". */
export type Audience = "staff" | "student" | "all";

export interface AppRoute {
  path: string;
  element: ReactElement;
  /** Non-admins see an error instead of the page. */
  adminOnly?: boolean;
  audience?: Audience;
}

export interface AppNavLink {
  to: string;
  label: string;
  adminOnly?: boolean;
  audience?: Audience;
}

export interface DashboardApp {
  id: string;
  /** Display name, e.g. "Windup Attendance". */
  name: string;
  /** One line for the hub home tile. */
  description: string;
  /** URL prefix every page of the app lives under, e.g. "/attendance". */
  base: string;
  /** The app's first page for mentors (the tile and the switcher link here). */
  home: string;
  /** The app's first page for students; omit if the app has nothing for students. */
  studentHome?: string;
  /** Tabs shown in the top bar while this app is open. */
  nav: AppNavLink[];
  routes: AppRoute[];
  /** Pages drawn without the top bar (e.g. the check-in QR display). */
  fullScreen?: Array<{ match: RegExp; route: AppRoute }>;
  /** Old top-level paths that redirect to the same path under `base` (e.g. "/events" → "/attendance/events"). */
  legacyPrefixes?: string[];
  /** Summary shown in the app's tile on the hub home page (mentors). */
  HomeCard?: ComponentType;
  /** Summary shown in the app's tile on a student's home page. */
  StudentHomeCard?: ComponentType;
}
