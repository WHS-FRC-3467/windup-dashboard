/** Works out which network connection reaches the robot and which one reaches the internet. */
import { execFile } from "node:child_process";
import { networkInterfaces, platform } from "node:os";
import { join } from "node:path";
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

/**
 * Reads the default route out of Windows' `route print -4`. It gives the connection's address, not its name, so that
 * is looked up. Only numbers are matched, because the words are in Windows' own language. The lowest metric wins.
 */
export function parseWindowsRoute(output: string, all: Interfaces): string | null {
  const routes = [...output.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+\S.*?\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s*$/gm)];
  const best = routes.sort((a, b) => Number(a[2]) - Number(b[2]))[0]?.[1];
  return Object.entries(all).find(([, addresses]) => addresses?.some((a) => a.address === best))?.[0] ?? null;
}

async function defaultInterface(all: Interfaces): Promise<string | null> {
  const timeout = { timeout: 3000 };
  if (platform() === "win32") return parseWindowsRoute((await run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "route.exe"), ["print", "-4", "0.0.0.0"], timeout)).stdout, all);
  if (platform() === "darwin") return parseDefaultRoute((await run("/sbin/route", ["-n", "get", "default"], timeout)).stdout);
  return parseDefaultRoute((await run("ip", ["route", "show", "default"], timeout)).stdout);
}

export async function readNetwork(robotHost: string): Promise<NetworkState> {
  const all = networkInterfaces();
  const robot = findRobotSide(robotHost, all);
  let internetInterface: string | null = null;
  try {
    internetInterface = await defaultInterface(all);
  } catch {
    // No default route: this computer has no way to the internet right now.
  }
  return { robotInterface: robot?.name ?? null, robotSideAddress: robot?.address ?? null, internetInterface };
}
