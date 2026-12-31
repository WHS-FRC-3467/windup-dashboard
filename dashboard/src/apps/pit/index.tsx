/** Windup Pit, the online half: shifts, the checklist, and how the pit is doing. The TV is in pit/. */
import type { DashboardApp } from "../types";
import { lazyPage } from "../../lazy";
import { PitHomeCard, PitStudentHomeCard } from "./HomeCard";

const StatusPage = lazyPage(() => import("./pages/Status"), "PitStatusPage");
const ShiftsPage = lazyPage(() => import("./pages/Shifts"), "PitShiftsPage");
const SetupPage = lazyPage(() => import("./pages/Setup"), "PitSetupPage");
const MyShiftsPage = lazyPage(() => import("./pages/MyShifts"), "MyPitShiftsPage");

export const pitApp: DashboardApp = {
  id: "pit",
  name: "Windup Pit",
  description: "Pit shifts, the match checklist, and how the pit and robot are doing.",
  base: "/pit",
  home: "/pit/status",
  studentHome: "/pit/my",
  nav: [
    { to: "/pit/status", label: "Status" },
    { to: "/pit/shifts", label: "Shifts" },
    { to: "/pit/setup", label: "Checklist and pit computer", adminOnly: true },
    { to: "/pit/my", label: "My shifts", audience: "student" },
  ],
  routes: [
    { path: "/pit", element: <StatusPage /> },
    { path: "/pit/status", element: <StatusPage /> },
    { path: "/pit/shifts", element: <ShiftsPage /> },
    { path: "/pit/setup", element: <SetupPage />, adminOnly: true },
    { path: "/pit/my", element: <MyShiftsPage />, audience: "student" },
  ],
  HomeCard: PitHomeCard,
  StudentHomeCard: PitStudentHomeCard,
};
