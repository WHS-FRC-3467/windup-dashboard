/** Windup Attendance: events, RSVPs, check-ins, slips and hours. */
import type { DashboardApp } from "../types";
import { EventsPage } from "./pages/Events";
import { EventDetailPage } from "./pages/EventDetail";
import { QrDisplayPage } from "./pages/QrDisplay";
import { ActivityPage } from "./pages/Activity";
import { PeoplePage } from "./pages/People";
import { PersonPage } from "./pages/Person";

export const attendanceApp: DashboardApp = {
  id: "attendance",
  name: "Windup Attendance",
  home: "/events",
  nav: [
    { to: "/events", label: "Events" },
    { to: "/activity", label: "Activity" },
    { to: "/people", label: "People" },
  ],
  routes: [
    { path: "/events", element: <EventsPage /> },
    { path: "/events/:id", element: <EventDetailPage /> },
    { path: "/activity", element: <ActivityPage /> },
    { path: "/people", element: <PeoplePage /> },
    { path: "/people/:userId", element: <PersonPage /> },
  ],
  fullScreen: [{ match: /^\/events\/[^/]+\/qr\/?$/, route: { path: "/events/:id/qr", element: <QrDisplayPage />, adminOnly: true } }],
};
