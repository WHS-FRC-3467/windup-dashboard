/**
 * Runs the pit server and the robot link together, on Windows or Mac: npm run pit
 * Ctrl+C stops both. If one stops by itself, it is started again.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../server/config.ts";
import { pythonNames } from "../server/logReports.ts";

const PIT = fileURLToPath(new URL("..", import.meta.url));
const robot = join(PIT, "robot");
const python = join(robot, pythonNames(process.platform === "win32").venv);
const RESTART_MS = 2000;

if (!existsSync(python) || !existsSync(join(PIT, "web/dist/index.html"))) {
  console.error("Windup Pit isn't set up yet. Follow the install step in pit/README.md first.");
  process.exit(1);
}

const url = `http://127.0.0.1:${loadConfig().port}`;
if (await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)) {
  console.error(`Windup Pit is already running at ${url}`);
  process.exit(1);
}

const running = new Map<string, ChildProcess>();
let stopping = false;

function start(name: string, command: string, args: string[], cwd: string): void {
  const child = spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, PYTHONUNBUFFERED: "1" } });
  running.set(name, child);
  child.on("error", (e) => console.error(`Couldn't start the ${name}: ${e.message}`));
  child.on("close", () => {
    if (stopping) return;
    console.error(`The ${name} stopped. Starting it again.`);
    setTimeout(() => !stopping && start(name, command, args, cwd), RESTART_MS);
  });
}

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopping = true;
    for (const child of running.values()) child.kill();
    process.exit(0);
  });

start("pit server", process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.ts"], PIT);
start("robot link", python, ["-m", "windup_robot", "--server", url], robot);
