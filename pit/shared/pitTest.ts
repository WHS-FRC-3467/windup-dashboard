/**
 * The pit test. Robot code moves each mechanism and measures it (frc.lib.pittest in W8-Library); the rules for
 * what passes are here. Some checks work from the first run. The rest compare with runs marked as healthy.
 */
import { z } from "zod";
import { deviceName, list, type TileTone } from "./names.ts";

const num = z.number().nullable();
const name = z.string().max(100);

/** What robot code publishes, as JSON, in /AdvantageKit/RealOutputs/PitTest/Report. */
export const pitReportSchema = z.object({
  /** Identifies a run. 0 until one has started. */
  run: z.number().int().nonnegative(),
  state: z.enum(["idle", "running", "paused", "finished", "aborted"]),
  /** Index of the current step. */
  step: z.number().int().nonnegative(),
  steps: z
    .array(
      z.object({
        name,
        seconds: z.number(),
        result: z.enum(["waiting", "running", "done", "skipped"]),
        /** Why the step was skipped. */
        note: z.string().max(200),
        channels: z
          .array(
            z.object({
              device: name,
              unit: z.string().max(20),
              /** Where the value should end up, within the tolerance. Without one, it must reach `min`. */
              target: num,
              tolerance: num,
              min: num,
              /** The rest is null until the step is done. */
              connected: z.boolean().nullable(),
              /** Averages over the last quarter of the step. */
              value: num,
              amps: num,
              peakAmps: num,
              /** Seconds until the value reached its target and stayed there. */
              reachedAfter: num,
            }),
          )
          .max(20),
      }),
    )
    .max(40),
});
export type PitReport = z.infer<typeof pitReportSchema>;
type Step = PitReport["steps"][number];
type Channel = Step["channels"][number];

export interface PitRun {
  /** null while it is still going. */
  id: number | null;
  at: number;
  report: PitReport;
  /** What the robot's alerts and device list said about each device while it was tested. */
  problems: Record<string, string[]>;
  /** Marked by a person as how the robot should behave. */
  healthy: boolean;
}

/** What a channel measures on a healthy robot. */
export interface Normal {
  value: number | null;
  amps: number | null;
  peakAmps: number | null;
  reachedAfter: number | null;
}

export interface PitTestState {
  /** The run going on now. */
  current: PitRun | null;
  /** The latest run that has ended. */
  last: PitRun | null;
  /** The steps robot code offers, if it has a pit test. */
  steps: string[];
  normals: Record<string, Normal>;
  healthyRuns: number;
}

/** How many healthy runs are averaged. Newer ones push out older ones, so limits follow changes to the robot. */
export const HEALTHY_KEPT = 3;

/** A step that is changed in robot code gets a new key, so it is never compared with how it used to be. */
export const channelKey = (step: Step, c: Channel) => [step.name, step.seconds, c.device, c.unit, c.target].join("|");

export function learnNormals(healthy: PitReport[]): Record<string, Normal> {
  const seen = new Map<string, Channel[]>();
  for (const report of healthy)
    for (const step of report.steps)
      if (step.result === "done") for (const c of step.channels) seen.set(channelKey(step, c), [...(seen.get(channelKey(step, c)) ?? []), c]);
  const mean = (cs: Channel[], key: keyof Normal) => {
    const xs = cs.map((c) => c[key]).filter((x) => x !== null);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };
  return Object.fromEntries(
    [...seen].map(([key, cs]) => [
      key,
      { value: mean(cs, "value"), amps: mean(cs, "amps"), peakAmps: mean(cs, "peakAmps"), reachedAfter: mean(cs, "reachedAfter") },
    ]),
  );
}

export interface Finding {
  device: string;
  tone: "bad" | "warn";
  text: string;
}

const show = (x: number) => (Math.abs(x) < 10 ? x.toFixed(1) : x.toFixed(0));

/**
 * Checks one motor. The comparisons with a healthy robot are our own starting limits, not a standard. Each needs
 * both a share and an amount over normal, so small currents that vary by an amp don't raise a warning.
 */
function checkChannel(c: Channel, problems: string[], normal: Normal | undefined): Finding | null {
  const device = deviceName(c.device);
  const bad = (text: string): Finding => ({ device, tone: "bad", text });
  const warn = (text: string): Finding => ({ device, tone: "warn", text });
  if (problems.length) return bad(problems[0]);
  if (!c.connected) return bad("lost its connection");
  if (c.value === null) return bad("gave no reading");

  if (c.target !== null) {
    if (Math.abs(c.value - c.target) > (c.tolerance ?? 0))
      return bad(c.target === 0 ? `ended ${show(c.value)} ${c.unit}` : `ended at ${show(c.value)} ${c.unit}, not ${show(c.target)}`);
  } else if (c.min !== null && c.value < c.min) return bad(c.value < -c.min ? "turned backwards" : "didn't turn");

  if (!normal) return null;
  const { amps, value } = normal;
  if (amps !== null && c.amps !== null) {
    const now = `${show(c.amps)} A, normally ${show(amps)} A`;
    if (c.amps > amps * 2 && c.amps > amps + 10) return bad(`drew ${now}: look for something rubbing or jammed`);
    if (c.amps > amps * 1.5 && c.amps > amps + 5) return warn(`drew ${now}: look for something rubbing`);
    if (amps >= 5 && c.amps < amps * 0.4) return warn(`drew only ${now}: check the belt, chain and gears`);
  }
  if (c.target === null && value !== null && value > 0) {
    const now = `${show(c.value)} ${c.unit}, normally ${show(value)}`;
    if (c.value < value * 0.5) return bad(`turned at ${now}`);
    if (c.value < value * 0.8) return warn(`turned at ${now}`);
  }
  if (normal.peakAmps !== null && c.peakAmps !== null && c.peakAmps > normal.peakAmps * 2 && c.peakAmps > normal.peakAmps + 15)
    return warn(`peaked at ${show(c.peakAmps)} A, normally ${show(normal.peakAmps)} A`);
  if (normal.reachedAfter !== null && c.reachedAfter !== null && c.reachedAfter > normal.reachedAfter * 1.5 + 0.3)
    return warn(`took ${c.reachedAfter.toFixed(1)} s, normally ${normal.reachedAfter.toFixed(1)} s`);
  return null;
}

export interface StepGrade {
  name: string;
  /** "off" when it hasn't run. */
  tone: TileTone;
  findings: Finding[];
  /** What was measured, or why it didn't run. */
  detail: string;
}

export interface Grade {
  tone: TileTone;
  text: string;
  detail: string;
  steps: StepGrade[];
}

function measured(step: Step): string {
  if (step.channels.length > 2) return `${step.channels.length} motors OK`;
  return step.channels
    .map((c) => (c.value === null ? "" : `${show(c.value)} ${c.unit}${c.amps === null ? "" : ` · ${show(c.amps)} A`}`))
    .filter(Boolean)
    .join(", ");
}

export function gradeRun(run: PitRun, normals: Record<string, Normal>): Grade {
  const { report } = run;
  const going = report.state === "running" || report.state === "paused";
  const steps = report.steps.map((step, i): StepGrade => {
    if (step.result === "skipped") return { name: step.name, tone: "bad", findings: [], detail: `Skipped: ${step.note}` };
    if (step.result !== "done")
      return { name: step.name, tone: "off", findings: [], detail: going ? (i === report.step ? (report.state === "paused" ? "Paused" : "Running") : "") : "Not run" };
    const findings = step.channels.flatMap((c) => checkChannel(c, run.problems[c.device] ?? [], normals[channelKey(step, c)]) ?? []);
    findings.sort((a, b) => Number(a.tone === "warn") - Number(b.tone === "warn"));
    return { name: step.name, tone: findings[0]?.tone ?? "good", findings, detail: measured(step) };
  });
  const named = (tone: TileTone) => list(steps.filter((s) => s.tone === tone).map((s) => s.name), 2);
  const learned = report.steps.some((s) => s.channels.some((c) => normals[channelKey(s, c)]));
  const base = { steps, detail: learned ? "Compared with healthy runs" : "Basic checks only: no healthy run saved" };
  if (going)
    return { ...base, tone: "off", text: report.state === "paused" ? "Paused" : "Running", detail: `Step ${report.step + 1} of ${steps.length}: ${report.steps[report.step]?.name ?? ""}` };
  if (named("bad")) return { ...base, tone: "bad", text: "Failed", detail: named("bad") };
  if (report.state === "aborted" || named("off")) return { ...base, tone: "warn", text: "Stopped early", detail: "Run it again" };
  if (named("warn")) return { ...base, tone: "warn", text: "Check", detail: named("warn") };
  return { ...base, tone: "good", text: "Passed" };
}

/** Only a complete run without a failure can teach the limits. */
export const canBeHealthy = (run: PitRun) =>
  run.id !== null && run.report.state === "finished" && run.report.steps.length > 0 && gradeRun(run, {}).steps.every((s) => s.tone === "good");

/** The run to show. One that was going when the robot was unplugged isn't current any more. */
export const shownRun = (p: PitTestState, robotLive: boolean): PitRun | null => (robotLive && p.current) || p.last;
