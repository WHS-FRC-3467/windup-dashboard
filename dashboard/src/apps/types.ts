/**
 * Dashboard side of the Windup Dashboard app contract (server side: src/apps/types.ts).
 * Each app lives in dashboard/src/apps/<id>/ and exports one DashboardApp; the shell
 * (App.tsx) draws its nav links and routes.
 */
import type { ReactElement } from "react";

export interface AppRoute {
  path: string;
  element: ReactElement;
  /** Non-admins see an error instead of the page. */
  adminOnly?: boolean;
}

export interface AppNavLink {
  to: string;
  label: string;
  adminOnly?: boolean;
}

export interface DashboardApp {
  id: string;
  /** Display name, e.g. "Windup Attendance". */
  name: string;
  /** Where the app's first page is (used for "/" and the app switcher). */
  home: string;
  nav: AppNavLink[];
  routes: AppRoute[];
  /** Pages drawn without the top bar (e.g. the check-in QR display). Admin only. */
  fullScreen?: Array<{ match: RegExp; route: AppRoute }>;
}
