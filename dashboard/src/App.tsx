import { useEffect, useState, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import type { MeResponse } from "../../src/api/types";
import { api, ApiError, AUTH_EVENT, signInUrl, signOut, type AuthProblem } from "./api";
import { ErrorBox, Loading, MeContext } from "./components";
import { setTimezone } from "./format";
import { EventsPage } from "./pages/Events";
import { EventDetailPage } from "./pages/EventDetail";
import { QrDisplayPage } from "./pages/QrDisplay";
import { ActivityPage } from "./pages/Activity";
import { PeoplePage } from "./pages/People";
import { PersonPage } from "./pages/Person";
import { SettingsPage } from "./pages/Settings";
import { HelpPage } from "./pages/Help";

type State = { kind: "loading" } | { kind: "ready"; me: MeResponse } | { kind: "unauthenticated" } | { kind: "forbidden" } | { kind: "error"; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    api<MeResponse>("/api/me")
      .then((me) => {
        setTimezone(me.timezone);
        setState({ kind: "ready", me });
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) setState({ kind: "unauthenticated" });
        else if (e instanceof ApiError && e.status === 403) setState({ kind: "forbidden" });
        else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [attempt]);

  useEffect(() => {
    const on = (ev: Event) => setState({ kind: (ev as CustomEvent<AuthProblem>).detail });
    window.addEventListener(AUTH_EVENT, on);
    return () => window.removeEventListener(AUTH_EVENT, on);
  }, []);

  if (state.kind === "loading")
    return (
      <Centered>
        <Loading />
      </Centered>
    );
  if (state.kind === "unauthenticated") return <SignIn />;
  if (state.kind === "forbidden") return <NoAccess />;
  if (state.kind === "error")
    return (
      <Centered>
        <ErrorBox message={state.message} onRetry={() => setAttempt((a) => a + 1)} />
      </Centered>
    );
  return (
    <MeContext.Provider value={state.me}>
      <SignedIn me={state.me} />
    </MeContext.Provider>
  );
}

function SignedIn({ me }: { me: MeResponse }) {
  const location = useLocation();
  const admin = me.role === "admin";
  // The QR display is full-screen (no navigation chrome).
  if (/^\/events\/[^/]+\/qr\/?$/.test(location.pathname)) {
    return admin ? (
      <Routes>
        <Route path="/events/:id/qr" element={<QrDisplayPage />} />
      </Routes>
    ) : (
      <Navigate to="/events" replace />
    );
  }
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/events" className="brand">
            <img className="brand-mark" src="/logo.png" alt="" width={40} height={40} />
            <span>Windham Watcher</span>
          </NavLink>
          <nav aria-label="Main" className="mainnav">
            <NavLink to="/events">Events</NavLink>
            <NavLink to="/activity">Activity</NavLink>
            <NavLink to="/people">People</NavLink>
            {admin && <NavLink to="/settings">Settings</NavLink>}
            <NavLink to="/help">Help</NavLink>
          </nav>
          <div className="userbox">
            <span className="user-email">
              {me.email}
              <span className="role-tag">{me.role}</span>
            </span>
            <button type="button" className="btn btn-small btn-ghost" onClick={signOut}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main id="main" className="container">
        <Routes>
          <Route path="/" element={<Navigate to="/events" replace />} />
          <Route path="/events" element={<EventsPage />} />
          <Route path="/events/:id" element={<EventDetailPage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/people" element={<PeoplePage />} />
          <Route path="/people/:userId" element={<PersonPage />} />
          <Route path="/settings" element={admin ? <SettingsPage /> : <ErrorBox message="Only admins can change settings." />} />
          <Route path="/help" element={<HelpPage />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <div className="centered">{children}</div>;
}

function SignIn() {
  return (
    <Centered>
      <div className="card signin">
        <img className="brand-mark brand-mark-lg" src="/logo.png" alt="" width={120} height={120} />
        <h1>Windham Watcher</h1>
        <p className="muted">RSVPs, check-ins and attendance for FRC Team 3467.</p>
        <a className="btn btn-primary btn-google" href={signInUrl()}>
          <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
            <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
            <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
            <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
            <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
          </svg>
          Sign in with Google
        </a>
      </div>
    </Centered>
  );
}

function NoAccess() {
  return (
    <Centered>
      <div className="card signin">
        <img className="brand-mark brand-mark-lg" src="/logo.png" alt="" width={120} height={120} />
        <h1>No access</h1>
        <p>Your Google account isn't on the Windham Watcher access list. Ask an admin to add you, or sign in with a different account.</p>
        <div className="row-gap center">
          <a className="btn btn-primary" href={signInUrl()}>
            Use a different account
          </a>
          <button type="button" className="btn" onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
    </Centered>
  );
}

function NotFound() {
  return (
    <div className="card">
      <h1>Page not found</h1>
      <p>
        <NavLink to="/events">Go to Events</NavLink>
      </p>
    </div>
  );
}
