/** Windup Attendance: events, RSVPs, check-ins, slips and hours. */
import type { DashboardApp } from "../types";
import { lazyPage } from "../../lazy";
import { AttendanceHomeCard } from "./HomeCard";
import { AttendanceStudentHomeCard } from "./StudentHomeCard";

const EventsPage = lazyPage(() => import("./pages/Events"), "EventsPage");
const EventDetailPage = lazyPage(() => import("./pages/EventDetail"), "EventDetailPage");
const QrDisplayPage = lazyPage(() => import("./pages/QrDisplay"), "QrDisplayPage");
const ActivityPage = lazyPage(() => import("./pages/Activity"), "ActivityPage");
const PeoplePage = lazyPage(() => import("./pages/People"), "PeoplePage");
const PersonPage = lazyPage(() => import("./pages/Person"), "PersonPage");
const RosterReviewPage = lazyPage(() => import("./pages/RosterReview"), "RosterReviewPage");
const MyEventsPage = lazyPage(() => import("./pages/MyEvents"), "MyEventsPage");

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
    { to: "/attendance/review", label: "Roster review" },
    { to: "/attendance/my", label: "My events", audience: "student" },
  ],
  routes: [
    { path: "/attendance/events", element: <EventsPage /> },
    { path: "/attendance/events/:id", element: <EventDetailPage /> },
    { path: "/attendance/activity", element: <ActivityPage /> },
    { path: "/attendance/people", element: <PeoplePage /> },
    { path: "/attendance/people/:userId", element: <PersonPage /> },
    { path: "/attendance/review", element: <RosterReviewPage /> },
    { path: "/attendance/my", element: <MyEventsPage />, audience: "student" },
  ],
  fullScreen: [{ match: /^\/attendance\/events\/[^/]+\/qr\/?$/, route: { path: "/attendance/events/:id/qr", element: <QrDisplayPage />, adminOnly: true } }],
  // Pre-hub URLs (bookmarks, Help links in old messages) redirect to /attendance/...
  legacyPrefixes: ["/events", "/activity", "/people"],
  HomeCard: AttendanceHomeCard,
  StudentHomeCard: AttendanceStudentHomeCard,
};
