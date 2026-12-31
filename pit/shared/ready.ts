/** Is the robot ready for its next match? The rules behind the Robot screen's tiles. */
import { parseChecklist, progress, type CrewState } from "./crew.ts";
import { deviceName, list, type TileTone } from "./names.ts";
import { gradeRun, shownRun, type PitTestState } from "./pitTest.ts";
import type { PitState, RobotReport } from "./state.ts";

/** Our own limits, not a standard. */
export const READY_VOLTS = 12.3;
export const BUSY_BUS_PERCENT = 80;
export const LOW_STORAGE_BYTES = 2e9;

export interface Tile {
  id: "code" | "battery" | "devices" | "buses" | "alerts" | "storage" | "checklist" | "pittest" | "logs";
  label: string;
  tone: TileTone;
  value: string;
  detail: string;
}

/** The robot's live data, or null when it can't be trusted right now, with why. */
function live(s: PitState): { robot: RobotReport | null; why: string } {
  if (!s.linkRunning) return { robot: null, why: "Robot link not running" };
  if (!s.robot) return { robot: null, why: "Robot not connected" };
  if (s.robot.fmsAttached) return { robot: null, why: "On the field" };
  if (s.robot.fmsAttached === null) return { robot: null, why: "Waiting for the robot" };
  return { robot: s.robot, why: "" };
}

export function readyTiles(s: PitState, crew: CrewState | null, pit: PitTestState | null = null): Tile[] {
  const { robot: r, why } = live(s);
  const off = (id: Tile["id"], label: string, detail = why): Tile => ({ id, label, tone: "off", value: "–", detail });
  const code = r?.codeConnected ? r : null;
  const tiles: Tile[] = [];

  tiles.push(
    !r
      ? off("code", "Robot code")
      : code
        ? { id: "code", label: "Robot code", tone: "good", value: "Running", detail: r.enabled ? "Robot is enabled" : "Robot is disabled" }
        : { id: "code", label: "Robot code", tone: "bad", value: "Not running", detail: "SystemCore answers, but robot code doesn't" },
  );

  if (!r || r.battery.volts === null) tiles.push(off("battery", "Battery", r ? "No voltage from the robot" : why));
  else {
    const low = r.battery.volts < READY_VOLTS;
    // While enabled, motors pull the voltage down, so it says nothing about charge.
    const tone = r.enabled ? "off" : low ? "bad" : r.battery.name ? "good" : "warn";
    tiles.push({
      id: "battery",
      label: "Battery",
      tone,
      value: `${r.battery.volts.toFixed(1)} V`,
      detail: r.enabled ? "Checked while disabled" : low ? `Below ${READY_VOLTS} V: swap it` : (r.battery.name ?? "Tag not read"),
    });
  }

  if (!code) tiles.push(off("devices", "Devices", r ? "Needs robot code" : why));
  else if (!code.devices.length) tiles.push(off("devices", "Devices", "Robot code hasn't listed any"));
  else {
    const missing = code.devices.filter((d) => !d.connected).map((d) => deviceName(d.name));
    tiles.push({
      id: "devices",
      label: "Devices",
      tone: missing.length ? "bad" : "good",
      value: missing.length ? `${missing.length} missing` : `All ${code.devices.length}`,
      detail: missing.length ? list(missing) : "Connected",
    });
  }

  if (!code?.buses.length) tiles.push(off("buses", "CAN buses", code ? "No bus in use" : r ? "Needs robot code" : why));
  else {
    const down = code.buses.filter((b) => !b.up);
    const errors = code.buses.filter((b) => b.newErrors > 0);
    const busy = code.buses.filter((b) => (b.load ?? 0) > BUSY_BUS_PERCENT);
    const names = (bs: typeof down) => list(bs.map((b) => b.name));
    tiles.push({
      id: "buses",
      label: "CAN buses",
      tone: down.length ? "bad" : errors.length || busy.length ? "warn" : "good",
      value: down.length ? "Down" : errors.length ? "Errors" : busy.length ? "Busy" : "Healthy",
      detail: down.length ? names(down) : errors.length ? `New errors on ${names(errors)}` : busy.length ? `Over ${BUSY_BUS_PERCENT}%: ${names(busy)}` : `${code.buses.length} in use`,
    });
  }

  // Alerts come from SystemCore's own server.
  if (!r?.systemConnected) tiles.push(off("alerts", "Alerts", r ? "SystemCore health not available" : why));
  else {
    const high = r.alerts.filter((a) => a.level === "high");
    const medium = r.alerts.filter((a) => a.level === "medium");
    const worst = high.length ? high : medium;
    tiles.push({
      id: "alerts",
      label: "Alerts",
      tone: high.length ? "bad" : medium.length ? "warn" : "good",
      value: worst.length ? `${worst.length} ${high.length ? "serious" : "to check"}` : "None",
      detail: worst[0]?.text ?? "Nothing from the robot",
    });
  }

  const free = r?.system.storageFreeBytes ?? null;
  tiles.push(
    free === null
      ? off("storage", "Storage", r ? "Not reported" : why)
      : {
          id: "storage",
          label: "Storage",
          tone: free < LOW_STORAGE_BYTES ? "bad" : "good",
          value: `${(free / 1e9).toFixed(1)} GB free`,
          detail: free < LOW_STORAGE_BYTES ? "Copy old logs, then clear them off the robot" : "On SystemCore",
        },
  );

  if (crew && parseChecklist(crew.checklist).length) {
    const { done, total } = progress(crew.checklist, crew.run);
    tiles.push({
      id: "checklist",
      label: "Checklist",
      tone: done === total ? "good" : "warn",
      value: done === total ? "Done" : `${total - done} left`,
      detail: crew.run.label,
    });
  }

  // The result stays after the robot is unplugged: it says how the last test went, not how the robot is now.
  const test = pit && shownRun(pit, r !== null);
  if (test) {
    const { tone, text, detail } = gradeRun(test, pit.normals);
    const at = new Date(test.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    tiles.push({ id: "pittest", label: "Pit test", tone, value: test.id === null ? text : `${text} at ${at}`, detail });
  } else tiles.push(off("pittest", "Pit test", "Not run yet"));

  const l = s.logs;
  tiles.push(
    !l
      ? off("logs", "Robot logs", "Nothing copied yet")
      : {
          id: "logs",
          label: "Robot logs",
          tone: l.phase === "error" ? "warn" : l.phase === "done" ? "good" : "off",
          value: l.phase === "copying" ? `Copying${l.percent === null ? "" : ` ${Math.floor(l.percent)}%`}` : l.phase === "done" ? "Copied" : l.phase === "error" ? "Problem" : "Waiting",
          detail: l.detail,
        },
  );
  return tiles;
}

export interface Verdict {
  tone: TileTone;
  text: string;
}
/**
 * Copying logs never decides whether the robot can play. A pit test that hasn't been run doesn't either, because
 * there isn't always time for one, but a failed one does until it is run again.
 */
export function verdict(s: PitState, tiles: Tile[]): Verdict {
  const { robot, why } = live(s);
  if (!robot) return { tone: "off", text: why };
  // Named, not counted: one loose cable shows up as both a missing device and an alert.
  const named = (tone: TileTone) => list(tiles.filter((t) => t.id !== "logs" && !(t.id === "pittest" && t.tone === "off") && t.tone === tone).map((t) => t.label.toLowerCase()));
  if (named("bad")) return { tone: "bad", text: `Not ready: ${named("bad")}` };
  // "Off" here means a check that couldn't be made, and that isn't the same as passing.
  if (named("off")) return { tone: "off", text: `Not checked: ${named("off")}` };
  if (named("warn")) return { tone: "warn", text: `Check: ${named("warn")}` };
  return { tone: "good", text: "Ready" };
}
