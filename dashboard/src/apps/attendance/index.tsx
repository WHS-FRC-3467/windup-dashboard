/** Windup Attendance: events, RSVPs, check-ins, slips and hours. */
import type { DashboardApp } from "../types";
import { EventsPage } from "./pages/Events";
import { EventDetailPage } from "./pages/EventDetail";
import { QrDisplayPage } from "./pages/QrDisplay";
import { ActivityPage } from "./pages/Activity";
import { PeoplePage } from "./pages/People";
import { PersonPage } from "./pages/Person";
import { AttendanceHomeCard } from "./HomeCard";
import { AttendanceStudentHomeCard } from "./StudentHomeCard";
import { MyEventsPage } from "./pages/MyEvents";

export const attendanceApp: DashboardApp = {
  id: "attendance",
  name: "Windup Attendance",
  description: "RSVPs, QR check-in, permission slips and hours for team events.",
  base: "/attendance",
  home: "/attendance/events",
  studentHome: "/attendance/my",
  nav: [
    { to: "/attendance/events", label: "Events" },
    { to: "/attendance/activity", label: "Activity" },
    { to: "/attendance/people", label: "People" },
    { to: "/attendance/my", label: "My events", audience: "student" },
  ],
  routes: [
    { path: "/attendance/events", element: <EventsPage /> },
    { path: "/attendance/events/:id", element: <EventDetailPage /> },
    { path: "/attendance/activity", element: <ActivityPage /> },
    { path: "/attendance/people", element: <PeoplePage /> },
    { path: "/attendance/people/:userId", element: <PersonPage /> },
    { path: "/attendance/my", element: <MyEventsPage />, audience: "student" },
  ],
  fullScreen: [{ match: /^\/attendance\/events\/[^/]+\/qr\/?$/, route: { path: "/attendance/events/:id/qr", element: <QrDisplayPage />, adminOnly: true } }],
  // Pre-hub URLs (bookmarks, Help links in old messages) redirect to /attendance/...
  legacyPrefixes: ["/events", "/activity", "/people"],
  HomeCard: AttendanceHomeCard,
  StudentHomeCard: AttendanceStudentHomeCard,
};
