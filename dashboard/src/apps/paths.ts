/** Pure URL helpers for the hub shell (kept free of React so tests can import them). */

interface HasBase {
  base: string;
}

/** The app whose pages live under this path, if any. */
export function appForPath<T extends HasBase>(apps: readonly T[], path: string): T | undefined {
  return apps.find((a) => path === a.base || path.startsWith(`${a.base}/`));
}

/** Where an old pre-hub URL goes: "/events/1?x" under base "/attendance" → "/attendance/events/1?x". */
export function legacyTarget(base: string, pathname: string, search = "", hash = ""): string {
  return `${base}${pathname}${search}${hash}`;
}
