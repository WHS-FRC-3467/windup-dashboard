/** Registry of Windup Dashboard apps (dashboard side). Mirrors src/apps/index.ts. */
import type { DashboardApp } from "./types";
import { attendanceApp } from "./attendance/index";

export const APPS: readonly DashboardApp[] = [attendanceApp];
