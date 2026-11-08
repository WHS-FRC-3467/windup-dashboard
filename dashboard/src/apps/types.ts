/**
 * Dashboard side of the Windup Dashboard app contract (server side: src/apps/types.ts).
 * Each app lives in dashboard/src/apps/<id>/ and exports one DashboardApp; the shell
 * (App.tsx) draws the hub home tiles, the app switcher, the app's tabs and its routes.
 */
import type { ComponentType, ReactElement } from "react";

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
  /** One line for the hub home tile. */
  description: string;
  /** URL prefix every page of the app lives under, e.g. "/attendance". */
  base: string;
  /** The app's first page (the tile and the switcher link here). */
  home: string;
  /** Tabs shown in the top bar while this app is open. */
  nav: AppNavLink[];
  routes: AppRoute[];
  /** Pages drawn without the top bar (e.g. the check-in QR display). */
  fullScreen?: Array<{ match: RegExp; route: AppRoute }>;
  /** Old top-level paths that redirect to the same path under `base` (e.g. "/events" → "/attendance/events"). */
  legacyPrefixes?: string[];
  /** Summary shown in the app's tile on the hub home page. */
  HomeCard?: ComponentType;
}
