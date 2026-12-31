/**
 * What the pit server sends to the TV, and what the robot link sends to the pit server.
 * Both halves of the pit program check against these definitions.
 */
import { z } from "zod";
import type { OnlinePerson, OnlineShift } from "./online.ts";
import { pitReportSchema } from "./pitTest.ts";

const num = z.number().nullable();
const flag = z.boolean().nullable();

/** Sent by the robot link (robot/windup_robot) a few times a second. null means "not known". */
export const robotReportSchema = z.object({
  /** Robot code's NetworkTables server (port 5810) is connected. */
  codeConnected: z.boolean(),
  /** SystemCore's own server (port 6810) is connected. It runs even when robot code doesn't. */
  systemConnected: z.boolean(),
  enabled: flag,
  fmsAttached: flag,
  robotCodeRunning: flag,
  battery: z.object({
    volts: num,
    /** Name read from the battery's RFID tag by the BatteryReader robot code. */
    name: z.string().nullable(),
    restingVolts: num,
    minVolts: num,
    enabledSeconds: num,
    energyWattHours: num,
  }),
  system: z.object({
    cpuPercent: num,
    tempC: num,
    storageFreeBytes: num,
    storageTotalBytes: num,
    osVersion: z.string().nullable(),
  }),
  /** Everything robot code reports as connected or not: motors, encoders, the gyro and cameras. */
  devices: z.array(z.object({ name: z.string(), connected: z.boolean() })).default([]),
  /** SystemCore's own CAN buses that have something on them. */
  buses: z
    .array(
      z.object({
        name: z.string(),
        up: z.boolean(),
        /** Percent of the bus in use. */
        load: num,
        /** Errors since this program connected to the robot. */
        newErrors: z.number(),
      }),
    )
    .default([]),
  /** Alerts that are on now. */
  alerts: z.array(z.object({ level: z.enum(["high", "medium", "low"]), text: z.string() })).default([]),
  /** Robot code's pit test. A report we can't read is dropped, so it never takes the rest of the robot's data with it. */
  pitTest: pitReportSchema.nullable().catch(null).default(null),
});
export type RobotReport = z.infer<typeof robotReportSchema>;

/** Copying logs off the robot, reported by the robot link. */
export const logReportSchema = z.object({
  phase: z.enum(["waiting", "copying", "done", "error"]),
  /** Plain words about what is happening or what went wrong. */
  detail: z.string(),
  /** Files left in this round, and how much of the current one has arrived. */
  left: z.number().int().nonnegative(),
  percent: z.number().min(0).max(100).nullable(),
  /** Newest log on this computer. */
  latest: z.string().nullable(),
});
export type LogReport = z.infer<typeof logReportSchema>;

export interface InternetTarget {
  name: string;
  ok: boolean;
  ms: number | null;
}

export interface InternetState {
  /** null until the first check finishes. */
  online: boolean | null;
  targets: InternetTarget[];
  checkedAt: number | null;
  lastOnlineAt: number | null;
}

export interface NetworkState {
  /** Interface holding an address on the robot's network, e.g. "en0". */
  robotInterface: string | null;
  robotSideAddress: string | null;
  /** Interface internet traffic leaves by. */
  internetInterface: string | null;
}

/** One of the services event data comes from. */
export interface FeedState {
  hasKey: boolean;
  /** When it last answered. */
  okAt: number | null;
  /** What went wrong the last time, in words, or null. */
  problem: string | null;
  /** Something to know that isn't a problem. */
  note: string | null;
}
export interface FeedsState {
  nexus: FeedState;
  tba: FeedState;
  event: { key: string; name: string | null; start: string | null } | null;
  /** The event was picked by date, not typed in. */
  auto: boolean;
  /** Our events this year. */
  choices: { key: string; name: string }[];
}

export type EventSource = "none" | "demo" | "live";

export interface PitState {
  now: number;
  /** The time to compare event times with. Differs from `now` only in the demo, which runs fast. */
  eventNow: number;
  /** Where event data comes from. "none" until Nexus or The Blue Alliance has answered. */
  eventSource: EventSource;
  feeds: FeedsState;
  team: number;
  robotHost: string;
  /** The link typed in on the Setup screen, or else the one The Blue Alliance has. */
  streamUrl: string;
  streamFound: boolean;
  /** The robot link program has reported in the last few seconds. */
  linkRunning: boolean;
  /** Live robot data, or null whenever it isn't live. Old values are never sent. */
  robot: RobotReport | null;
  robotLastSeenAt: number | null;
  /** null until the robot link has looked for logs. */
  logs: LogReport | null;
  internet: InternetState;
  network: NetworkState;
}

export type Tone = "good" | "bad" | "off";
export interface Check {
  id: "link" | "robot" | "battery" | "internet" | "network";
  label: string;
  tone: Tone;
  value: string;
  detail: string;
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function robotCheck(s: PitState): Check {
  const base = { id: "robot", label: "Robot" } as const;
  if (!s.linkRunning) return { ...base, tone: "off", value: "Unknown", detail: "The robot link program isn't running" };
  const r = s.robot;
  if (!r) return { ...base, tone: "off", value: "Not connected", detail: `Looking for ${s.robotHost}` };
  if (r.fmsAttached) return { ...base, tone: "off", value: "On the field", detail: "Reading paused until the robot is back" };
  if (!r.codeConnected)
    return { ...base, tone: "bad", value: "No robot code", detail: "SystemCore answers, but robot code doesn't" };
  if (r.enabled === null)
    return { ...base, tone: "off", value: "Connected", detail: "Waiting for the robot to say whether it's on the field" };
  const bits: string[] = [];
  if (r.system.tempC !== null) bits.push(`${Math.round(r.system.tempC)} °C`);
  if (r.system.storageFreeBytes !== null) bits.push(`${gb(r.system.storageFreeBytes)} free`);
  if (!r.systemConnected) bits.push("SystemCore health not available");
  const value = r.enabled ? "Enabled" : "Disabled";
  return { ...base, tone: "good", value, detail: bits.join(" · ") || "Reading live data" };
}

function batteryCheck(s: PitState): Check {
  const base = { id: "battery", label: "Battery" } as const;
  const b = s.robot?.fmsAttached ? null : s.robot?.battery;
  if (!b || (b.volts === null && b.name === null))
    return { ...base, tone: "off", value: "Unknown", detail: "Shown when the robot is connected" };
  const volts = b.volts === null ? "" : `${b.volts.toFixed(1)} V`;
  if (!b.name) return { ...base, tone: "bad", value: volts || "Unknown", detail: "Battery tag not read" };
  return { ...base, tone: "good", value: [b.name, volts].filter(Boolean).join(" · "), detail: "Name read from its tag" };
}

function internetCheck(s: PitState): Check {
  const base = { id: "internet", label: "Internet" } as const;
  if (s.internet.online === null) return { ...base, tone: "off", value: "Checking", detail: "" };
  const detail = s.internet.targets
    .map((t) => `${t.name} ${t.ok ? `${t.ms} ms` : "no answer"}`)
    .join(" · ");
  return { ...base, tone: s.internet.online ? "good" : "bad", value: s.internet.online ? "Online" : "Offline", detail };
}

function networkCheck(s: PitState): Check {
  const base = { id: "network", label: "Two networks" } as const;
  const { robotInterface: r, robotSideAddress: a, internetInterface: i } = s.network;
  if (!r)
    return { ...base, tone: "bad", value: "No robot network", detail: "Give Ethernet a fixed address; see the README" };
  if (!i) return { ...base, tone: "bad", value: "No internet network", detail: `Robot side: ${r} (${a})` };
  if (r === i)
    return {
      ...base,
      tone: "bad",
      value: "Sharing one network",
      detail: `Internet traffic goes out ${r}, the robot's side. Clear its Router field`,
    };
  return { ...base, tone: "good", value: "Separate", detail: `Robot: ${r} (${a}) · Internet: ${i}` };
}

/** The Setup screen's checks, also used by the network test. */
export function setupChecks(s: PitState): Check[] {
  return [
    {
      id: "link",
      label: "Robot link program",
      tone: s.linkRunning ? "good" : "bad",
      value: s.linkRunning ? "Running" : "Not running",
      detail: s.linkRunning ? "" : "On the Mac mini, run npm run mac:status. On Windows, start it as the README says",
    },
    robotCheck(s),
    batteryCheck(s),
    internetCheck(s),
    networkCheck(s),
  ];
}

/** What came from Windup Dashboard, for the TV. The last copy is kept, so it still shows without internet. */
export interface OnlineState {
  /** A key has been saved on the Setup screen. */
  connected: boolean;
  /** When the dashboard last answered. */
  syncedAt: number | null;
  /** What went wrong the last time, in words, or null. */
  problem: string | null;
  shifts: OnlineShift[];
  people: OnlinePerson[];
  callsOn: boolean;
  /** Admins change the checklist's items online, so the TV can't. */
  checklistOnline: boolean;
}
