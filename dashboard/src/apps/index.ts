/** Registry of Windup Dashboard apps (dashboard side). Mirrors src/apps/index.ts. */
import type { DashboardApp } from "./types";
import { attendanceApp } from "./attendance/index";
import { transportApp } from "./transport/index";
import { purchasesApp } from "./purchases/index";
import { camApp } from "./cam/index";
import { pitApp } from "./pit/index";

export const APPS: readonly DashboardApp[] = [attendanceApp, transportApp, purchasesApp, camApp, pitApp];
