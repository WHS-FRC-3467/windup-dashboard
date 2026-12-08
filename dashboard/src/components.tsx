import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { MeResponse } from "../../src/api/types";
import { api, errorMessage } from "./api";

export const MeContext = createContext<MeResponse | null>(null);
export function useMe(): MeResponse {
  const me = useContext(MeContext);
  if (!me) throw new Error("useMe outside of the signed-in app");
  return me;
}
export const useIsAdmin = () => useMe().role === "admin";

/** Load JSON from the API; reloads when `path` changes. `path = null` skips loading. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!path) return;
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    api<T>(path, { signal: ctl.signal })
      .then((d) => setData(d))
      .catch((e) => {
        if (!ctl.signal.aborted) setError(errorMessage(e));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setLoading(false);
      });
    return () => ctl.abort();
  }, [path, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <p className="muted" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" /> {label}
    </p>
  );
}

export function ErrorBox({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="alert alert-error" role="alert">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="btn btn-small" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export type Tone = "neutral" | "good" | "bad" | "warn" | "info";

export function Badge({ tone = "neutral", children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function Avatar({ src, name }: { src: string | null; name: string }) {
  if (src) return <img className="avatar" src={src} alt="" width={28} height={28} loading="lazy" />;
  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
  return (
    <span className="avatar avatar-fallback" aria-hidden="true">
      {initials || "?"}
    </span>
  );
}

/**
 * A status message for actions ("Saved", errors). Success messages fade after a few seconds.
 * A new error is scrolled into view when it's off-screen (e.g. on a phone, scrolled down to the
 * button that failed), smoothly unless the person prefers reduced motion.
 */
export function useFlash() {
  const [flash, setFlash] = useState<{ tone: "good" | "bad" | "warn"; text: string; n: number } | null>(null);
  const timer = useRef<number>();
  const count = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const show = useCallback((tone: "good" | "bad" | "warn", text: string) => {
    setFlash({ tone, text, n: ++count.current });
    window.clearTimeout(timer.current);
    if (tone === "good") timer.current = window.setTimeout(() => setFlash(null), 4000);
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el || flash?.tone !== "bad") return;
    const r = el.getBoundingClientRect();
    const top = document.querySelector<HTMLElement>(".topbar")?.getBoundingClientRect().bottom ?? 0;
    if (r.top >= top && r.bottom <= window.innerHeight) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
  }, [flash]);
  const node = flash ? (
    // Keyed by message, so a repeated error is announced again.
    <div
      key={flash.n}
      ref={box}
      className={`alert alert-${flash.tone === "good" ? "good" : flash.tone === "warn" ? "warn" : "error"}`}
      role={flash.tone === "bad" ? "alert" : "status"}
    >
      <span>{flash.text}</span>
      <button type="button" className="btn-link" onClick={() => setFlash(null)} aria-label="Dismiss">
        ×
      </button>
    </div>
  ) : null;
  return { show, node };
}

export function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-header">
      <h1>{title}</h1>
      {children && <div className="page-actions">{children}</div>}
    </div>
  );
}
