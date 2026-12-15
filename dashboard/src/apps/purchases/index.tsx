/** Windup Purchases: part requests, approvals, vendor carts, tracking, spending and reimbursements. */
import type { DashboardApp } from "../types";
import { lazyPage } from "../../lazy";
import { PurchasesHomeCard, PurchasesStudentHomeCard } from "./HomeCard";

const RequestPage = lazyPage(() => import("./pages/Request"), "PurchaseRequestPage");
const MyRequestsPage = lazyPage(() => import("./pages/MyRequests"), "MyPurchaseRequestsPage");
const ApprovalsPage = lazyPage(() => import("./pages/Approvals"), "PurchaseApprovalsPage");
const CartsPage = lazyPage(() => import("./pages/Carts"), "PurchaseCartsPage");
const TrackingPage = lazyPage(() => import("./pages/Tracking"), "PurchaseTrackingPage");
const BoardPage = lazyPage(() => import("./pages/Board"), "PurchaseBoardPage");
const HistoryPage = lazyPage(() => import("./pages/History"), "PurchaseHistoryPage");
const SpendingPage = lazyPage(() => import("./pages/Spending"), "PurchaseSpendingPage");
const TreasurerPage = lazyPage(() => import("./pages/Treasurer"), "PurchaseTreasurerPage");
const ReimbursementsPage = lazyPage(() => import("./pages/Reimbursements"), "PurchaseReimbursementsPage");

export const purchasesApp: DashboardApp = {
  id: "purchases",
  name: "Windup Purchases",
  description: "Request parts, approve them, order by vendor and track the budget.",
  base: "/purchases",
  home: "/purchases/request",
  studentHome: "/purchases/request",
  nav: [
    { to: "/purchases/request", label: "Request", audience: "all" },
    { to: "/purchases/my", label: "My requests", audience: "all" },
    { to: "/purchases/approvals", label: "Approvals", audience: "staff" },
    { to: "/purchases/carts", label: "Carts", audience: "staff" },
    { to: "/purchases/tracking", label: "Tracking", audience: "staff" },
    { to: "/purchases/history", label: "History", audience: "staff" },
    { to: "/purchases/spending", label: "Spending", audience: "staff" },
    { to: "/purchases/treasurer", label: "Treasurer", audience: "staff" },
    { to: "/purchases/reimbursements", label: "Reimbursements", audience: "all" },
  ],
  routes: [
    { path: "/purchases/request", element: <RequestPage />, audience: "all" },
    { path: "/purchases/my", element: <MyRequestsPage />, audience: "all" },
    { path: "/purchases/approvals", element: <ApprovalsPage />, audience: "staff" },
    { path: "/purchases/carts", element: <CartsPage />, audience: "staff" },
    { path: "/purchases/tracking", element: <TrackingPage />, audience: "staff" },
    { path: "/purchases/board", element: <BoardPage />, audience: "staff" },
    { path: "/purchases/history", element: <HistoryPage />, audience: "staff" },
    { path: "/purchases/spending", element: <SpendingPage />, audience: "staff" },
    { path: "/purchases/treasurer", element: <TreasurerPage />, audience: "staff" },
    { path: "/purchases/reimbursements", element: <ReimbursementsPage />, audience: "all" },
  ],
  HomeCard: PurchasesHomeCard,
  StudentHomeCard: PurchasesStudentHomeCard,
};
