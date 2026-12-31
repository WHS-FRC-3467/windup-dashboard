/** Settings kept on this computer, outside the repo, so updating the code never touches them. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export function pitHome(): string {
  if (process.env.WINDUP_PIT_HOME) return process.env.WINDUP_PIT_HOME;
  return platform() === "darwin"
    ? join(homedir(), "Library", "Application Support", "Windup Pit")
    : join(homedir(), ".windup-pit");
}

/** 3467 -> 10.34.67.2 (WPILib's 10.TE.AM.2). */
export function robotAddress(team: number): string {
  return `10.${Math.floor(team / 100)}.${team % 100}.2`;
}

const schema = z.object({
  team: z.number().int().min(1).max(25599).default(3467),
  /** Leave unset to use 10.TE.AM.2. */
  robotHost: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).default(3467),
  streamUrl: z.string().default(""),
  /** SystemCore's login for copying logs. These are its factory settings. */
  robotUser: z.string().default("systemcore"),
  robotPassword: z.string().default("systemcore"),
  /** Windup Dashboard, and the key it gave this computer. Set the key on the Setup screen. */
  dashboardUrl: z
    .string()
    .regex(/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$)/, "must start with https://")
    .default("https://windham-watcher.team3467.workers.dev"),
  dashboardKey: z.string().default(""),
  /** Keys for event data, from frc.nexus/api and thebluealliance.com/account. Set them on the Setup screen. */
  nexusKey: z.string().default(""),
  tbaKey: z.string().default(""),
  /** Like "2027njfla". Empty = our event going on now, or the next one. */
  eventKey: z.string().default(""),
});
export type Config = z.infer<typeof schema>;

const file = () => join(pitHome(), "config.json");

export function loadConfig(): Config {
  let text: string;
  try {
    text = readFileSync(file(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return schema.parse({});
    throw e;
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch (e) {
    throw new Error(`${file()} has a mistake in it: ${(e as Error).message}`);
  }
}

/** Written to a second file first, so losing power can't leave half a file. */
export function saveConfig(config: Config): void {
  mkdirSync(pitHome(), { recursive: true });
  const tmp = `${file()}.tmp`;
  // It holds the keys, so only this account may read it.
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file());
}
