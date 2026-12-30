/**
 * Phase 0 test: can this computer read the robot and use the internet at the same time?
 * Run it on the Mac mini with the robot plugged in and a stream playing on the TV:
 *   npm run network-test            (10 minutes)
 *   npm run network-test -- 2       (2 minutes)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { loadConfig, pitHome } from "../server/config.ts";
import { setupChecks, type PitState } from "../shared/state.ts";

export interface Sample {
  robot: boolean;
  internet: boolean;
  separate: boolean;
}

/** Robot data counts only when a real value arrived, not just a connection. */
export function sample(state: PitState | null): Sample {
  const checks = state ? setupChecks(state) : [];
  return {
    robot: typeof state?.robot?.battery.volts === "number",
    internet: state?.internet.online === true,
    separate: checks.find((c) => c.id === "network")?.tone === "good",
  };
}

const share = (list: boolean[]) => (list.length ? list.filter(Boolean).length / list.length : 0);

/** The longest run of misses, in samples (one per second). */
export function longestGap(list: boolean[]): number {
  let longest = 0;
  let run = 0;
  for (const ok of list) longest = Math.max(longest, (run = ok ? 0 : run + 1));
  return longest;
}

export interface Line {
  name: string;
  pass: boolean;
  detail: string;
}

export function grade(samples: Sample[]): Line[] {
  const robot = samples.map((s) => s.robot);
  const internet = samples.map((s) => s.internet);
  const pct = (n: number) => `${(Math.floor(n * 1000) / 10).toFixed(1)}%`;
  return [
    {
      name: "Robot data",
      pass: share(robot) >= 0.99 && longestGap(robot) <= 5,
      detail: `live ${pct(share(robot))} of the time, longest gap ${longestGap(robot)} s (needs 99%, 5 s)`,
    },
    {
      name: "Internet",
      pass: share(internet) >= 0.95,
      detail: `online ${pct(share(internet))} of the time (needs 95%)`,
    },
    {
      name: "Two networks",
      pass: samples.length > 0 && samples.every((s) => s.separate),
      detail: `separate ${pct(share(samples.map((s) => s.separate)))} of the time (needs 100%)`,
    },
  ];
}

async function main() {
  const minutes = Number(process.argv[2] ?? 10);
  if (!(minutes > 0)) {
    console.error("Give a number of minutes, for example: npm run network-test -- 2");
    process.exit(2);
  }
  const url = `http://127.0.0.1:${loadConfig().port}/api/state`;
  const read = async (): Promise<PitState | null> => {
    try {
      return (await (await fetch(url, { signal: AbortSignal.timeout(900) })).json()) as PitState;
    } catch {
      return null;
    }
  };
  const first = await read();
  if (!first) {
    console.error("Windup Pit isn't running. Start it first (npm run mac:status shows how).");
    process.exit(2);
  }
  console.log(`Testing for ${minutes} min. Keep the stream playing on the TV.\n`);
  for (const c of setupChecks(first)) console.log(`  ${c.label}: ${c.value}${c.detail ? ` (${c.detail})` : ""}`);
  console.log("");

  const samples: Sample[] = [];
  const total = Math.max(1, Math.round(minutes * 60));
  const start = Date.now();
  for (let i = 0; i < total; i++) {
    await new Promise((r) => setTimeout(r, Math.max(0, start + i * 1000 - Date.now())));
    samples.push(sample(await read()));
    if ((i + 1) % 30 === 0) console.log(`  ${i + 1} s: robot ${samples.at(-1)!.robot ? "ok" : "MISSING"}, internet ${samples.at(-1)!.internet ? "ok" : "MISSING"}`);
  }
  const lines = grade(samples);

  // Only a person can see whether the video froze.
  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("\nDid the stream play the whole time without freezing? (y/n) ")).trim().toLowerCase();
    rl.close();
    lines.push({ name: "Stream", pass: answer.startsWith("y"), detail: "as seen on the TV" });
  } else {
    lines.push({ name: "Stream", pass: false, detail: "not checked: run this in Terminal so it can ask" });
  }

  const passed = lines.every((l) => l.pass);
  const report = [
    `Windup Pit network test, ${new Date(start).toLocaleString()}, ${minutes} min`,
    ...lines.map((l) => `${l.pass ? "PASS" : "FAIL"}  ${l.name}: ${l.detail}`),
    passed ? "PASSED" : "NOT PASSED",
  ].join("\n");
  const folder = join(pitHome(), "network-tests");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${new Date(start).toISOString().slice(0, 19).replaceAll(":", "-")}.txt`);
  writeFileSync(file, `${report}\n`);
  console.log(`\n${report}\n\nSaved to ${file}`);
  process.exit(passed ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
