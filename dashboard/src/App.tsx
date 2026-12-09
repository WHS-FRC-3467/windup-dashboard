import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router";
import type { MeResponse } from "../../src/api/types";
import { api, ApiError, AUTH_EVENT, errorMessage, signInUrl, signOut, slackLinkUrl, slackSignInUrl, unlinkSlack, type AuthProblem } from "./api";
import { ErrorBox, Loading, MeContext } from "./components";
import { setTimezone } from "./format";
import { lazyPage } from "./lazy";
import { HomePage } from "./pages/Home";
import { APPS } from "./apps/index";
import type { Audience, DashboardApp } from "./apps/types";
import { audienceAllows, homeFor, visibleApps } from "./apps/visible";
import { appForPath, legacyTarget } from "./apps/paths";

const SettingsPage = lazyPage(() => import("./pages/Settings"), "SettingsPage");
const HelpPage = lazyPage(() => import("./pages/Help"), "HelpPage");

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

/** Signed-in person: a small button (initial + role) that opens their email and Sign out. */
function AccountMenu({ me }: { me: MeResponse }) {
  const location = useLocation();
  const who = me.email ?? me.name ?? "Signed in";
  const initial = (me.name ?? me.email ?? "?").trim().charAt(0).toUpperCase() || "?";
  return (
    <details className="userbox account-menu" key={location.pathname}>
      <summary aria-label={`Account: ${who} (${me.role})`} title={who}>
        <span className="account-avatar" aria-hidden="true">
          {initial}
        </span>
        <span className="role-tag">{me.role}</span>
        <span className="app-switcher-caret" aria-hidden="true">
          ▾
        </span>
      </summary>
      <div className="app-switcher-menu account-menu-panel">
        <div className="account-who">
          {me.name && me.email ? <strong>{me.name}</strong> : null}
          <span className="user-email">{who}</span>
        </div>
        {me.kind === "staff" && <SlackAccount me={me} />}
        <button type="button" className="btn btn-small btn-ghost" onClick={signOut}>
          Sign out
        </button>
      </div>
    </details>
  );
}

const SLACK_SOURCE: Record<NonNullable<MeResponse["slack"]>["source"], string> = {
  slack_signin: "Connected by you",
  admin: "Set by an admin",
  email: "Found by your email",
};

/** Staff: which Slack account the dashboard DMs (src/auth/staffSlack.ts), with Connect / Disconnect. */
function SlackAccount({ me }: { me: MeResponse }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = me.slack;
  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await unlinkSlack();
      location.reload();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <div className="account-slack">
      <span className="small muted">Slack</span>
      {s ? (
        <span>
          <strong>{s.name ?? s.userId}</strong> <span className="small muted">· {SLACK_SOURCE[s.source]}</span>
        </span>
      ) : (
        <span className="small">Not connected, so the dashboard can't send you Slack messages.</span>
      )}
      <div className="account-slack-actions">
        <a className="btn btn-small" href={slackLinkUrl()}>
          {s ? (s.source === "email" ? "Use another account" : "Change") : "Connect Slack"}
        </a>
        {s && s.source !== "email" && (
          <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={disconnect}>
            {busy ? "…" : "Disconnect"}
          </button>
        )}
      </div>
      {error && <span className="small error-text">{error}</span>}
    </div>
  );
}

interface NavItem {
  to: string;
  label: string;
}

/**
 * The app's tabs on one row. Tabs that don't fit move into a "More" menu, so the top bar keeps
 * the same height whatever app is open and however many tabs it has.
 */
function MainNav({ label, links }: { label: string; links: NavItem[] }) {
  const location = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  // Indexes of the tabs shown on the row (the rest go into "More").
  const [shownIdx, setShownIdx] = useState<number[]>(() => links.map((_, i) => i));
  const key = links.map((l) => `${l.to}|${l.label}`).join(",");
  const isActive = (to: string) => location.pathname === to || location.pathname.startsWith(`${to}/`);
  const activeIdx = links.findIndex((l) => isActive(l.to));

  useLayoutEffect(() => {
    const nav = navRef.current;
    const meas = measureRef.current;
    if (!nav || !meas) return;
    const compute = () => {
      const avail = nav.clientWidth;
      const widths = [...meas.querySelectorAll<HTMLElement>("[data-tab]")].map((e) => e.offsetWidth);
      const more = meas.querySelector<HTMLElement>("[data-more]")?.offsetWidth ?? 90;
      const gap = parseFloat(getComputedStyle(nav).columnGap) || 4;
      const all = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, widths.length - 1);
      if (all <= avail + 0.5) return setShownIdx(widths.map((_, i) => i));
      // The current page's tab always stays on the row; then tabs in order while they fit.
      const keep = new Set<number>();
      let used = more;
      if (activeIdx >= 0) {
        keep.add(activeIdx);
        used += gap + widths[activeIdx];
      }
      for (let i = 0; i < widths.length; i++) {
        if (keep.has(i)) continue;
        if (used + gap + widths[i] > avail) break;
        keep.add(i);
        used += gap + widths[i];
      }
      setShownIdx([...keep].sort((a, b) => a - b));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(nav);
    document.fonts?.ready.then(compute).catch(() => undefined);
    return () => ro.disconnect();
  }, [key, activeIdx]);

  const shown = links.filter((_, i) => shownIdx.includes(i));
  const extra = links.filter((_, i) => !shownIdx.includes(i));
  return (
    <nav ref={navRef} aria-label={label} className="mainnav">
      {shown.map((n) => (
        <NavLink key={n.to} to={n.to}>
          {n.label}
        </NavLink>
      ))}
      {extra.length > 0 && (
        // Keyed by path so the menu closes after navigating.
        <details className="nav-more" key={location.pathname}>
          <summary>
            More <span className="app-switcher-caret">▾</span>
          </summary>
          <ul className="app-switcher-menu nav-more-menu">
            {extra.map((n) => (
              <li key={n.to}>
                <NavLink to={n.to}>{n.label}</NavLink>
              </li>
            ))}
          </ul>
        </details>
      )}
      {/* Invisible copy used to measure every tab's width. */}
      <div ref={measureRef} className="mainnav-measure" aria-hidden="true">
        {links.map((n) => (
          <span key={n.to} data-tab className="mainnav-tab">
            {n.label}
          </span>
        ))}
        <span data-more className="mainnav-tab">
          More <span className="app-switcher-caret">▾</span>
        </span>
      </div>
    </nav>
  );
}

function SignedIn({ me }: { me: MeResponse }) {
  const location = useLocation();
  const admin = me.role === "admin";
  const staff = me.kind === "staff";
  const apps = visibleApps(me, APPS);
  const routeOk = (r: { adminOnly?: boolean; audience?: Audience }) => audienceAllows(me, r.audience) && (admin || !r.adminOnly);
  // Full-screen pages (e.g. the check-in QR display) have no navigation chrome.
  const full = apps.flatMap((a) => a.fullScreen ?? []).find((f) => f.match.test(location.pathname));
  if (full) {
    return routeOk(full.route) ? (
      <Routes>
        <Route path={full.route.path} element={full.route.element} />
      </Routes>
    ) : (
      <Navigate to="/" replace />
    );
  }
  const current = appForPath(apps, location.pathname);
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-inner">
          <NavLink to="/" className="brand" end>
            <img className="brand-mark" src="/logo.png" alt="" width={40} height={40} />
            <span className="brand-text">Windup Dashboard</span>
          </NavLink>
          <AppSwitcher current={current} apps={apps} me={me} />
          <MainNav
            label={current ? current.name : "Main"}
            links={[
              ...(current?.nav ?? []).filter(routeOk).map((n) => ({ to: n.to, label: n.label })),
              ...(admin ? [{ to: "/settings", label: "Settings" }] : []),
              ...(staff ? [{ to: "/help", label: "Help" }] : []),
            ]}
          />
          <AccountMenu me={me} />
        </div>
      </header>
      <main id="main" className="container">
        <Routes>
          <Route path="/" element={<HomePage />} />
          {apps.flatMap((a) => a.routes).map((r) => (
            <Route
              key={r.path}
              path={r.path}
              element={routeOk(r) ? r.element : <ErrorBox message={audienceAllows(me, r.audience) ? "Only admins can open this page." : "This page isn't available to you."} />}
            />
          ))}
          {apps.flatMap((a) => (a.legacyPrefixes ?? []).map((p) => <Route key={p} path={`${p}/*`} element={<LegacyRedirect base={a.base} />} />))}
          <Route path="/settings" element={admin ? <SettingsPage /> : <ErrorBox message="Only admins can change settings." />} />
          <Route path="/help" element={staff ? <HelpPage /> : <ErrorBox message="This page isn't available to you." />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}

/** Old pre-hub URL (e.g. /events/123?x=1) → same path under the app's base. */
function LegacyRedirect({ base }: { base: string }) {
  const { pathname, search, hash } = useLocation();
  return <Navigate to={legacyTarget(base, pathname, search, hash)} replace />;
}

/** Dropdown in the top bar to jump between the hub home and each app. */
function AppSwitcher({ current, apps, me }: { current: DashboardApp | undefined; apps: DashboardApp[]; me: MeResponse }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const location = useLocation();
  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [location.pathname]);
  useEffect(() => {
    const close = (e: MouseEvent | KeyboardEvent) => {
      const d = ref.current;
      if (!d?.open) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !d.contains(e.target as Node)) d.open = false;
    };
    document.addEventListener("click", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", close);
    };
  }, []);
  return (
    <details className="app-switcher" ref={ref}>
      <summary>
        <span className="app-switcher-label">{current ? current.name : "Apps"}</span>
        <span aria-hidden="true" className="app-switcher-caret">▾</span>
      </summary>
      <ul className="app-switcher-menu">
        <li>
          <NavLink to="/" end>
            Home
          </NavLink>
        </li>
        {apps.map((a) => (
          <li key={a.id}>
            <NavLink to={homeFor(me, a)} className={a === current ? "active" : undefined} aria-current={a === current ? "true" : undefined}>
              {a.name}
            </NavLink>
          </li>
        ))}
      </ul>
    </details>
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
        <h1>Windup Dashboard</h1>
        <p className="muted">Team tools for FRC Team 3467: attendance, transportation and more.</p>
        <p className="signin-who">Students</p>
        <a className="btn btn-primary btn-slack" href={slackSignInUrl()}>
          Sign in with Slack
        </a>
        <p className="signin-who">Mentors and admins</p>
        <a className="btn btn-google" href={signInUrl()}>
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
        <p>Your Google account isn't on the Windup Dashboard access list. Ask an admin to add you, or sign in with a different account.</p>
        <p className="muted">Students: use Sign in with Slack instead.</p>
        <div className="row-gap center">
          <a className="btn btn-primary" href={slackSignInUrl()}>
            Sign in with Slack
          </a>
          <a className="btn" href={signInUrl()}>
            Use a different Google account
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
        <NavLink to="/">Go to the home page</NavLink>
      </p>
    </div>
  );
}
