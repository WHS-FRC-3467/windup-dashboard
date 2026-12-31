/** Checklist, batteries and borrowed tools: what the server sends the TV, and the rules both use. */
import { z } from "zod";

// ---------------------------------------------------------------- checklist

export interface ChecklistRun {
  id: number;
  /** "Qual 12", or "Practice" when no match is coming up. */
  label: string;
  /** Item text to when it was ticked. */
  done: Record<string, number>;
}

/** One item per line. A line ending in ":" is a heading. */
export const STARTER_CHECKLIST = `Mechanical:
Bumpers on, right color, pins in
Bolts, chains and belts checked
Wheels and modules checked
Nothing loose or hanging out
Electrical:
Fresh battery in and strapped down
Battery leads and main breaker tight
Radio and Ethernet seated
Drive team:
Right code deployed
Auto picked with the drive team
Controllers and Driver Station ready`;

export interface ChecklistLine {
  text: string;
  heading: boolean;
}

export function parseChecklist(source: string): ChecklistLine[] {
  const seen = new Set<string>();
  const lines: ChecklistLine[] = [];
  for (const raw of source.split("\n")) {
    const text = raw.trim();
    // Ticks are kept by an item's text, so the same line can't appear twice.
    if (!text || seen.has(text)) continue;
    seen.add(text);
    lines.push(text.endsWith(":") ? { text: text.slice(0, -1).trim(), heading: true } : { text, heading: false });
  }
  return lines.filter((l) => l.text);
}

export function progress(source: string, run: ChecklistRun): { done: number; total: number } {
  const items = parseChecklist(source).filter((l) => !l.heading);
  return { done: items.filter((i) => run.done[i.text]).length, total: items.length };
}

// ---------------------------------------------------------------- batteries

export type BatteryStatus = "robot" | "empty" | "charging" | "retired";

export interface Battery {
  name: string;
  status: BatteryStatus;
  /** When it got its current status. */
  since: number;
  /** Times it really ran the robot: enabled for a minute or more. */
  uses: number;
  /** What it was last put in for, e.g. "Qual 12". */
  lastFor: string | null;
  /** Voltage before the robot was enabled, last time it was in. */
  restingVolts: number | null;
  /** Lowest voltage in each of its latest real uses, newest first (up to 3). */
  recentMinVolts: number[];
}

/** The robot code counts a battery as used after this long enabled (BatteryConstants.USED_THRESHOLD). */
export const USED_SECONDS = 60;
/** Our own limits, not a standard. Change them once you have seen how your batteries behave. */
export const WEAK_RESTING_VOLTS = 12.3;
export const WEAK_MIN_VOLTS = 7.5;
/** Longer than this on the charger makes no difference to which one we suggest. */
export const FULL_CHARGE_MS = 2 * 3600_000;

const average = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

/** Why a battery looks weak, or null. */
export function weakReason(b: Battery): string | null {
  if (b.restingVolts !== null && b.restingVolts < WEAK_RESTING_VOLTS) return `Started at only ${b.restingVolts.toFixed(1)} V last time`;
  const low = average(b.recentMinVolts);
  if (low !== null && low < WEAK_MIN_VOLTS) return `Dropped to ${low.toFixed(1)} V in recent matches`;
  return null;
}

/**
 * The charging battery to use next: not weak, longest on the charger (to the quarter hour, up to
 * 2 hours), then the one that held its voltage best, then the least used. null if none is charging.
 */
export function suggestBattery(list: Battery[], now: number): Battery | null {
  const quarters = (b: Battery) => Math.floor(Math.min(now - b.since, FULL_CHARGE_MS) / (15 * 60_000));
  const held = (b: Battery) => average(b.recentMinVolts) ?? 0;
  return (
    list
      .filter((b) => b.status === "charging")
      .sort(
        (a, b) =>
          Number(weakReason(a) !== null) - Number(weakReason(b) !== null) ||
          quarters(b) - quarters(a) ||
          held(b) - held(a) ||
          a.uses - b.uses ||
          a.name.localeCompare(b.name, undefined, { numeric: true }),
      )[0] ?? null
  );
}

/** "5 min", "2 h 10 min". */
export function durationText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

// ---------------------------------------------------------------- borrowed tools

/**
 * out: they have it. needed: they have it and we want it back. returned: we have it.
 * given: theirs to keep, like raw material or cheap parts.
 */
export const loanStatus = z.enum(["out", "needed", "returned", "given"]);
export type LoanStatus = z.infer<typeof loanStatus>;

export interface Loan {
  id: number;
  /** The team that borrowed it from us. */
  team: string;
  item: string;
  qty: number;
  status: LoanStatus;
  borrowedAt: number;
  returnedAt: number | null;
}

export const newLoanSchema = z.object({
  team: z.string().trim().min(1, "Type the team that borrowed it").max(20, "That team name is too long"),
  item: z.string().trim().min(1, "Type what they borrowed").max(80, "Use a shorter name for the item"),
  /** Theirs to keep. */
  given: z.boolean().default(false),
  qty: z.number("Quantity must be a whole number").int("Quantity must be a whole number").min(1, "Quantity must be at least 1").max(999, "Quantity is too big"),
});

// ----------------------------------------------------------------

export interface CrewState {
  checklist: string;
  run: ChecklistRun;
  batteries: Battery[];
  /** Everything still out, plus the latest returns and gifts. Ones we need back come first. */
  loans: Loan[];
  /** All gifts, including ones too old to be in `loans`. */
  givenCount: number;
}
