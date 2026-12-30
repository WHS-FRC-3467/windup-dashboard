/** Reads battery-history.csv, which the BatteryReader robot code (BatteryHistoryIOFile) keeps on the robot. */

const COLUMNS = ["Time", "Event", "UID", "Name", "Match", "RestingVolts", "MinVolts", "EnergyWattHours", "EnabledSeconds"];

/** One stretch between turning the robot on and off. */
export interface BatteryRun {
  /** The same every time the file is read, even after more lines are added to this run. */
  key: string;
  name: string;
  /** "Qual 12", or null outside of a match. */
  match: string | null;
  at: number;
  restingVolts: number | null;
  minVolts: number | null;
  energyWattHours: number;
  enabledSeconds: number;
}

/** "NHDUR QUALIFICATION 12" to "Qual 12". */
export function historyMatch(text: string): string | null {
  const m = /(\S+)\s+(\d+)$/.exec(text.trim());
  if (!m || Number(m[2]) === 0) return null;
  const kind = m[1].toLowerCase();
  const level = kind.includes("qual") ? "Qual" : kind.includes("prac") ? "Practice" : kind.includes("elim") || kind.includes("playoff") ? "Playoff" : null;
  return level && `${level} ${m[2]}`;
}

/** The runs in the file. Damaged lines, and runs with no name or no known time, are left out. */
export function readBatteryHistory(csv: string): BatteryRun[] {
  const runs: (BatteryRun & { uid: string })[] = [];
  let current: (BatteryRun & { uid: string }) | null = null;
  const number = (s: string) => (s === "" || !Number.isFinite(Number(s)) ? null : Number(s));
  for (const line of csv.split(/\r?\n/)) {
    const c = line.split(",");
    // The robot can lose power halfway through a line.
    if (c.length !== COLUMNS.length || c[0] === COLUMNS[0] || (c[1] !== "BOOT" && c[1] !== "DISABLED") || number(c[8]) === null) continue;
    const at = Date.parse(c[0]); // NaN for "unknown", before the robot knows the time
    if (c[1] === "BOOT" || !current || current.uid !== c[2]) {
      current = { key: "", uid: c[2], name: "", match: null, at: NaN, restingVolts: null, minVolts: null, energyWattHours: 0, enabledSeconds: 0 };
      runs.push(current);
    }
    // Each line repeats the totals since the robot was turned on, so the last one wins.
    current.name = c[3].trim() || current.name;
    current.match = historyMatch(c[4]) ?? current.match;
    current.restingVolts = number(c[5]) ?? current.restingVolts;
    current.minVolts = number(c[6]) ?? current.minVolts;
    current.energyWattHours = number(c[7]) ?? current.energyWattHours;
    current.enabledSeconds = number(c[8])!;
    if (!Number.isNaN(at)) {
      current.key ||= `${c[2]}|${c[0]}`;
      current.at = at;
    }
  }
  return runs.filter((r) => r.name && r.key).map(({ uid: _, ...r }) => r);
}
