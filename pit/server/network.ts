/** Works out which network connection reaches the robot and which one reaches the internet. */
import { execFile } from "node:child_process";
import { networkInterfaces, platform } from "node:os";
import { promisify } from "node:util";
import type { NetworkState } from "../shared/state.ts";

const run = promisify(execFile);
type Interfaces = ReturnType<typeof networkInterfaces>;

/** The interface with an address on the robot's network (same first three numbers as the robot). */
export function findRobotSide(robotHost: string, all: Interfaces): { name: string; address: string } | null {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(robotHost)) return null;
  const prefix = robotHost.slice(0, robotHost.lastIndexOf(".") + 1);
  for (const [name, addresses] of Object.entries(all)) {
    const hit = addresses?.find((a) => a.family === "IPv4" && !a.internal && a.address.startsWith(prefix));
    if (hit) return { name, address: hit.address };
  }
  return null;
}

/** Reads the interface name out of `route -n get default` (macOS) or `ip route show default` (Linux). */
export function parseDefaultRoute(output: string): string | null {
  return /interface:\s*(\S+)/.exec(output)?.[1] ?? /\bdev\s+(\S+)/.exec(output)?.[1] ?? null;
}

export async function readNetwork(robotHost: string): Promise<NetworkState> {
  const robot = findRobotSide(robotHost, networkInterfaces());
  let internetInterface: string | null = null;
  try {
    const { stdout } =
      platform() === "darwin"
        ? await run("/sbin/route", ["-n", "get", "default"], { timeout: 3000 })
        : await run("ip", ["route", "show", "default"], { timeout: 3000 });
    internetInterface = parseDefaultRoute(stdout);
  } catch {
    // No default route: this computer has no way to the internet right now.
  }
  return { robotInterface: robot?.name ?? null, robotSideAddress: robot?.address ?? null, internetInterface };
}
