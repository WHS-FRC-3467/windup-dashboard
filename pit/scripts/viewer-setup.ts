/**
 * Puts the team's log viewer on this computer, so matches can be replayed without internet:
 *   npm run viewer                    the latest from GitHub
 *   npm run viewer -- --from <folder> a copy of the log-viewer repo already here
 * Needs internet once. It also brings the robot's 3D model, which lives in that repo.
 */
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { viewerFolder } from "../server/replay.ts";
import { makeModel } from "./model.ts";
import type { ViewerInfo } from "../shared/replay.ts";

const REPO = "https://codeload.github.com/WHS-FRC-3467/log-viewer/tar.gz/refs/heads/main";

/** The newest FRC fields, and the newest robot that the team added itself. */
export function describe(lite: string, bundled: string, ours: string): ViewerInfo {
  const newest = (folder: string, kind: string) =>
    readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(kind))
      .flatMap((e) => {
        try {
          const config = JSON.parse(readFileSync(join(folder, e.name, "config.json"), "utf8")) as { name: string; isFTC?: boolean };
          return config.isFTC || /FTC|Evergreen/.test(e.name) ? [] : [{ folder: e.name, name: config.name, year: Number(/20\d\d/.exec(e.name)?.[0] ?? 0) }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.year - a.year)[0];
  const field = (kind: string) => {
    const f = newest(bundled, kind);
    return f ? `FRC:${f.name}` : null;
  };
  const robot = newest(ours, "Robot_");
  return { lite: lite.replace(/^v/, ""), robot: robot?.name ?? null, robotFolder: robot?.folder ?? null, field2d: field("Field2d_"), field3d: field("Field3d_") };
}

export async function installViewer(from?: string): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), "windup-viewer-"));
  try {
    const source = join(work, "log-viewer");
    mkdirSync(source);
    if (from) cpSync(resolve(from), source, { recursive: true, filter: (p) => !/[/\\](\.git|node_modules|dist)$/.test(p) });
    else {
      const res = await fetch(REPO);
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      writeFileSync(join(work, "log-viewer.tar.gz"), Buffer.from(await res.arrayBuffer()));
      // No full path: some versions of tar on Windows read "C:" as the name of another computer.
      execFileSync("tar", ["-xzf", "../log-viewer.tar.gz", "--strip-components=1"], { cwd: source });
    }
    // Through a shell, because npm is a script on Windows and can't be run directly.
    const run = (command: string) => execSync(command, { cwd: source, stdio: "inherit" });
    run("npm ci --no-audit --no-fund");
    run("npm run build");
    const lite = JSON.parse(readFileSync(join(source, "lite.config.json"), "utf8")).version as string;
    const info = describe(lite, join(source, "dist/viewer/assets"), join(source, "assets"));
    writeFileSync(join(source, "dist/version.json"), JSON.stringify(info));

    if (info.robotFolder) {
      // The rest works without it.
      try {
        const model = await makeModel(join(source, "assets", info.robotFolder), join(source, "dist/model"));
        console.log(`3D model ready: ${model.name}, ${model.parts} parts`);
      } catch (e) {
        console.error(`No 3D model: ${(e as Error).message}`);
      }
    }

    // Copied beside the old one first, so a failure partway leaves the old one working.
    const target = viewerFolder();
    rmSync(`${target}.new`, { recursive: true, force: true });
    cpSync(join(source, "dist"), `${target}.new`, { recursive: true });
    rmSync(`${target}.old`, { recursive: true, force: true });
    if (existsSync(target)) renameSync(target, `${target}.old`);
    renameSync(`${target}.new`, target);
    rmSync(`${target}.old`, { recursive: true, force: true });
    console.log(`Log viewer installed (AdvantageScope Lite ${lite})`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { from: { type: "string" } } });
  installViewer(values.from).catch((e) => {
    console.error(`Couldn't install the log viewer: ${(e as Error).message}`);
    process.exit(1);
  });
}
