/** Windup Transport: team bus, carpools and rides to and from events. */
import type { DashboardApp } from "../types";
import { lazyPage } from "../../lazy";
import { TransportHomeCard, TransportStudentHomeCard } from "./HomeCard";

const TransportEventsPage = lazyPage(() => import("./pages/Events"), "TransportEventsPage");
const TransportBoardPage = lazyPage(() => import("./pages/Board"), "TransportBoardPage");
const TransportRollCallPage = lazyPage(() => import("./pages/RollCall"), "TransportRollCallPage");
const MyTransportPage = lazyPage(() => import("./pages/My"), "MyTransportPage");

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
    { path: "/transport/events/:id/rollcall/:vid", element: <TransportRollCallPage />, audience: "staff" },
    { path: "/transport/my", element: <MyTransportPage />, audience: "student" },
  ],
  HomeCard: TransportHomeCard,
  StudentHomeCard: TransportStudentHomeCard,
};
