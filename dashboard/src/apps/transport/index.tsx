/** Windup Transport: team bus, carpools and rides to and from events. */
import type { DashboardApp } from "../types";
import { TransportEventsPage } from "./pages/Events";
import { TransportBoardPage } from "./pages/Board";
import { MyTransportPage } from "./pages/My";
import { TransportHomeCard, TransportStudentHomeCard } from "./HomeCard";

export const transportApp: DashboardApp = {
  id: "transport",
  name: "Windup Transport",
  description: "Team bus, carpools and rides to and from events.",
  base: "/transport",
  home: "/transport/events",
  studentHome: "/transport/my",
  nav: [
    { to: "/transport/events", label: "Events", audience: "staff" },
    { to: "/transport/my", label: "My rides", audience: "student" },
  ],
  routes: [
    { path: "/transport/events", element: <TransportEventsPage />, audience: "staff" },
    { path: "/transport/events/:id", element: <TransportBoardPage />, audience: "staff" },
    { path: "/transport/my", element: <MyTransportPage />, audience: "student" },
  ],
  HomeCard: TransportHomeCard,
  StudentHomeCard: TransportStudentHomeCard,
};
