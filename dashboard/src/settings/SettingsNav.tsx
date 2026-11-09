/**
 * "On this page" tree for the Settings form: a sticky sidebar on wide screens, a collapsible
 * "Jump to…" menu on narrow ones. Highlights the section in view and, when jumping, opens any
 * collapsed card (event types, transport rules) so the target is visible.
 */
import { useEffect, useMemo, useState, type MouseEvent } from "react";

export interface NavNode {
  id: string;
  label: string;
  /** Shown dimmed, e.g. an app that's switched off. */
  note?: string;
  children?: NavNode[];
}

const WIDE = "(min-width: 1000px)";

/**
 * Height covered at the top of the window by sticky bars: the site top bar (tall on phones) and,
 * on narrow screens, the sticky "Jump to" menu.
 */
function coveredTop(): number {
  const bar = document.querySelector<HTMLElement>(".topbar")?.offsetHeight ?? 0;
  const jump = document.querySelector<HTMLElement>(".settings-nav-mobile summary")?.offsetHeight ?? 0;
  return bar + jump;
}

/** Keep --topbar-h / --savebar-h (used by the nav's sticky CSS) in step with the real bar sizes. */
function useStickyBarSizes(): void {
  useEffect(() => {
    const root = document.documentElement;
    const measure = () => {
      root.style.setProperty("--topbar-h", `${document.querySelector<HTMLElement>(".topbar")?.offsetHeight ?? 0}px`);
      root.style.setProperty("--savebar-h", `${document.querySelector<HTMLElement>(".save-bar")?.offsetHeight ?? 0}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const sel of [".topbar", ".save-bar"]) {
      const el = document.querySelector(sel);
      if (el) ro.observe(el);
    }
    return () => {
      ro.disconnect();
      root.style.removeProperty("--topbar-h");
      root.style.removeProperty("--savebar-h");
    };
  }, []);
}

function flatten(nodes: NavNode[]): string[] {
  return nodes.flatMap((n) => [n.id, ...flatten(n.children ?? [])]);
}

function useMediaQuery(q: string): boolean {
  const get = () => typeof window !== "undefined" && !!window.matchMedia?.(q).matches;
  const [m, setM] = useState(get);
  useEffect(() => {
    const mq = window.matchMedia?.(q);
    if (!mq) return;
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [q]);
  return m;
}

/** Scroll to a section, opening it (and any collapsed <details> around it) first. */
export function revealSection(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  for (let d: HTMLElement | null = el; d; d = d.parentElement) if (d instanceof HTMLDetailsElement) d.open = true;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const top = el.getBoundingClientRect().top + window.scrollY - coveredTop() - 12;
  window.scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" });
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  el.focus({ preventScroll: true });
  history.replaceState(null, "", `#${id}`);
}

function useActiveSection(ids: string[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      let cur: string | null = null;
      const line = coveredTop() + 48;
      for (const id of ids) {
        const el = document.getElementById(id);
        // Skip sections hidden inside a closed card.
        if (!el || el.offsetParent === null) continue;
        if (el.getBoundingClientRect().top <= line) cur = id;
      }
      // At the very bottom the last sections can't reach the top: pick the last one.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
        for (let i = ids.length - 1; i >= 0; i--) {
          const el = document.getElementById(ids[i]);
          if (el && el.offsetParent !== null) {
            cur = ids[i];
            break;
          }
        }
      }
      setActive(cur ?? ids[0] ?? null);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ids]);
  return active;
}

export function SettingsNav({ tree }: { tree: NavNode[] }) {
  // The tree is rebuilt on every render of the page; only re-subscribe when the sections change.
  const key = flatten(tree).join("|");
  const ids = useMemo(() => key.split("|"), [key]);
  const active = useActiveSection(ids);
  const wide = useMediaQuery(WIDE);
  const [open, setOpen] = useState(false);
  useStickyBarSizes();

  // Opening the page at #section (e.g. a shared link) jumps there once the form has rendered.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id && ids.includes(id)) requestAnimationFrame(() => revealSection(id));
    // Only on first render.
  }, []);

  const go = (e: MouseEvent, id: string) => {
    e.preventDefault();
    if (!wide) {
      // Close the menu now (not on the next render) so the jump is measured without its height.
      const menu = (e.currentTarget as HTMLElement).closest("details");
      if (menu) menu.open = false;
      setOpen(false);
    }
    revealSection(id);
  };

  const list = (nodes: NavNode[], depth: number) => (
    <ul className={depth === 0 ? "settings-nav-list" : "settings-nav-sub"}>
      {nodes.map((n) => (
        <li key={n.id}>
          <a href={`#${n.id}`} className={`settings-nav-link depth-${depth}${active === n.id ? " active" : ""}`} aria-current={active === n.id ? "location" : undefined} onClick={(e) => go(e, n.id)}>
            {n.label}
            {n.note && <span className="settings-nav-note"> · {n.note}</span>}
          </a>
          {n.children && n.children.length > 0 && list(n.children, depth + 1)}
        </li>
      ))}
    </ul>
  );

  if (wide) {
    return (
      <nav className="settings-nav" aria-label="Settings sections">
        <p className="settings-nav-title">On this page</p>
        {list(tree, 0)}
      </nav>
    );
  }
  return (
    <nav className="settings-nav settings-nav-mobile" aria-label="Settings sections">
      <details open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Jump to a section…</summary>
        {list(tree, 0)}
      </details>
    </nav>
  );
}
