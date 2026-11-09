/** Route-level code splitting: pages load on first visit, so the first download stays small. */
import { lazy, Suspense, type ComponentType } from "react";
import { Loading } from "./components";

/** `lazyPage(() => import("./pages/Settings"), "SettingsPage")` → a component that loads that export on demand. */
export function lazyPage<M extends Record<string, unknown>, K extends keyof M & string>(load: () => Promise<M>, name: K): ComponentType {
  const Lazy = lazy(async () => ({ default: (await load())[name] as ComponentType }));
  return function LazyPage() {
    return (
      <Suspense fallback={<Loading />}>
        <Lazy />
      </Suspense>
    );
  };
}
