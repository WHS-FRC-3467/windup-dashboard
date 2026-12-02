/** Windup CAM: G-code for the shop's CNC router from DXF parts. Staff only. */
import type { DashboardApp } from "../types";
import { lazyPage } from "../../lazy";
import { CamHomeCard } from "./HomeCard";

const NewJobPage = lazyPage(() => import("./pages/NewJob"), "CamNewJobPage");
const JobsPage = lazyPage(() => import("./pages/Jobs"), "CamJobsPage");
const JobPage = lazyPage(() => import("./pages/Job"), "CamJobPage");
const ConfigPage = lazyPage(() => import("./pages/Config"), "CamConfigPage");

export const camApp: DashboardApp = {
  id: "cam",
  name: "Windup CAM",
  description: "Make G-code for the CNC router from DXF parts, and keep the job history.",
  base: "/cam",
  home: "/cam/new",
  nav: [
    { to: "/cam/new", label: "New job" },
    { to: "/cam/jobs", label: "History" },
    { to: "/cam/config", label: "Machine config" },
  ],
  routes: [
    // "/cam" too: the sign-in redirect and old links land there.
    { path: "/cam", element: <NewJobPage /> },
    { path: "/cam/new", element: <NewJobPage /> },
    { path: "/cam/jobs", element: <JobsPage /> },
    { path: "/cam/jobs/:id", element: <JobPage /> },
    { path: "/cam/config", element: <ConfigPage /> },
  ],
  HomeCard: CamHomeCard,
};
