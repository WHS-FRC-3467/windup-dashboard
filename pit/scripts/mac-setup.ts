/**
 * Sets up the pit computer so Windup Pit starts at login:
 *   npm run mac:install | mac:status | mac:uninstall
 * `install --dry-run <folder>` only writes the login items to a folder, on any computer.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
// Mac paths, even when a dry run or a test is on Windows.
import { delimiter, join } from "node:path/posix";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, pitHome, saveConfig } from "../server/config.ts";
import { viewerInstalled } from "../server/replay.ts";
import { installViewer } from "./viewer-setup.ts";

export const PIT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

export interface LoginItem {
  label: string;
  args: string[];
  cwd: string;
  log: string;
  /** Restart it whenever it stops. */
  keepAlive: boolean;
}

export function loginItems(opts: { pit: string; home: string; node: string; port: number }): LoginItem[] {
  const { pit, home, node, port } = opts;
  const server = `http://127.0.0.1:${port}`;
  const chrome = [
    "/usr/bin/open", "-na", "Google Chrome", "--args",
    "--kiosk", "--no-first-run", "--autoplay-policy=no-user-gesture-required",
    // Its own profile, so nobody's bookmarks or saved logins are on the pit TV.
    `--user-data-dir=${join(home, "chrome")}`,
    `http://localhost:${port}`,
  ];
  return [
    {
      label: "com.team3467.pit.server",
      // caffeinate keeps the Mac and the TV awake while the server runs.
      args: ["/usr/bin/caffeinate", "-dims", node, "--disable-warning=ExperimentalWarning", join(pit, "server/index.ts")],
      cwd: pit,
      log: join(home, "logs/server.log"),
      keepAlive: true,
    },
    {
      label: "com.team3467.pit.robot",
      args: [join(pit, "robot/.venv/bin/python"), "-m", "windup_robot", "--server", server],
      cwd: join(pit, "robot"),
      log: join(home, "logs/robot.log"),
      keepAlive: true,
    },
    {
      label: "com.team3467.pit.tv",
      // Wait up to a minute for the server, then open the TV page either way: it reconnects itself.
      args: [
        "/bin/sh", "-c",
        'url=$1; shift; i=0; until /usr/bin/curl -sf -o /dev/null "$url" || [ $i -ge 60 ]; do i=$((i+1)); sleep 1; done; exec "$@"',
        "windup-pit-tv", `${server}/api/state`, ...chrome,
      ],
      cwd: pit,
      log: join(home, "logs/tv.log"),
      keepAlive: false,
    },
  ];
}

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function plist(item: LoginItem): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(item.label)}</string>
  <key>ProgramArguments</key>
  <array>
${item.args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(item.cwd)}</string>
  <key>EnvironmentVariables</key><dict><key>PYTHONUNBUFFERED</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><${item.keepAlive}/>
  <key>StandardOutPath</key><string>${xml(item.log)}</string>
  <key>StandardErrorPath</key><string>${xml(item.log)}</string>
</dict>
</plist>
`;
}

/** The path as found on PATH. Homebrew's real path changes with every update; this one doesn't. */
function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    try {
      const file = join(dir, name);
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

const agents = join(homedir(), "Library/LaunchAgents");
const domain = `gui/${userInfo().uid}`;
const say = (cmd: string, args: string[], cwd = PIT) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

/** Stops an item and waits until macOS has let go of it, or starting it again can fail. */
function stop(label: string): void {
  spawnSync("launchctl", ["bootout", `${domain}/${label}`], { stdio: "ignore" });
  for (let i = 0; i < 50 && spawnSync("launchctl", ["print", `${domain}/${label}`], { stdio: "ignore" }).status === 0; i++)
    spawnSync("sleep", ["0.2"]);
}

async function install(dryRun: string | undefined): Promise<void> {
  const config = loadConfig();
  const home = pitHome();
  const items = loginItems({ pit: PIT, home, node: onPath("node") ?? process.execPath, port: config.port });
  if (dryRun) {
    mkdirSync(dryRun, { recursive: true });
    for (const item of items) writeFileSync(join(dryRun, `${item.label}.plist`), plist(item));
    console.log(`Wrote ${items.length} login items to ${dryRun}. Nothing was installed.`);
    return;
  }
  const python = onPath("python3");
  if (!python || spawnSync(python, ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"]).status !== 0)
    throw new Error("Python 3.10 or newer is needed. Install it from python.org, then run this again.");
  if (spawnSync("open", ["-Ra", "Google Chrome"], { stdio: "ignore" }).status !== 0)
    throw new Error("Google Chrome is needed. Install it, then run this again.");

  say("npm", ["run", "build"]);
  say(python, ["-m", "venv", "robot/.venv"]);
  say(join(PIT, "robot/.venv/bin/python"), ["-m", "pip", "install", "--quiet", "-r", "robot/requirements.txt"]);
  // Replays and the 3D model need it, but nothing else does.
  if (!viewerInstalled()) await installViewer().catch((e) => console.error(`The log viewer isn't installed: ${(e as Error).message}\nRun npm run viewer to try again.`));
  saveConfig(config);
  mkdirSync(join(home, "logs"), { recursive: true });
  mkdirSync(agents, { recursive: true });
  for (const item of items) {
    const file = join(agents, `${item.label}.plist`);
    writeFileSync(file, plist(item));
    stop(item.label);
    say("launchctl", ["bootstrap", domain, file]);
  }
  console.log(`\nInstalled. Windup Pit starts at login. Settings and logs are in ${home}`);
}

async function main(): Promise<void> {
  const [command, flag, folder] = process.argv.slice(2);
  const dryRun = flag === "--dry-run" ? folder : undefined;
  if (platform() !== "darwin" && !dryRun) throw new Error("This only runs on a Mac.");
  const labels = loginItems({ pit: PIT, home: pitHome(), node: "node", port: 3467 }).map((i) => i.label);
  if (command === "install") await install(dryRun);
  else if (command === "uninstall") {
    for (const label of labels) {
      stop(label);
      rmSync(join(agents, `${label}.plist`), { force: true });
    }
    console.log(`Removed the login items. Settings and logs are still in ${pitHome()}`);
  } else if (command === "status") {
    for (const label of labels) {
      const out = spawnSync("launchctl", ["print", `${domain}/${label}`], { encoding: "utf8" });
      const state = /^\s*state = (.+)$/m.exec(out.stdout ?? "")?.[1];
      console.log(`${label}: ${out.status !== 0 ? "not installed" : (state ?? "installed")}`);
    }
    console.log("The tv item stops after it opens Chrome; that is normal.");
    console.log(`Logs: ${join(pitHome(), "logs")}`);
  } else throw new Error("Use install, status or uninstall.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
