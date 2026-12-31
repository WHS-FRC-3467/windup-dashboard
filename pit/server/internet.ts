import type { InternetState } from "../shared/state.ts";

export const TARGETS = [
  { name: "Nexus", url: "https://frc.nexus/" },
  { name: "Blue Alliance", url: "https://www.thebluealliance.com/" },
];

/** Asks each site for headers only, to save cellular data. Any answer counts as reachable. */
export async function checkInternet(prev: InternetState, get: typeof fetch = fetch, timeoutMs = 5000): Promise<InternetState> {
  const targets = await Promise.all(
    TARGETS.map(async ({ name, url }) => {
      const start = performance.now();
      try {
        await get(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
        return { name, ok: true, ms: Math.round(performance.now() - start) };
      } catch {
        return { name, ok: false, ms: null };
      }
    }),
  );
  const online = targets.some((t) => t.ok);
  const now = Date.now();
  return { online, targets, checkedAt: now, lastOnlineAt: online ? now : prev.lastOnlineAt };
}
