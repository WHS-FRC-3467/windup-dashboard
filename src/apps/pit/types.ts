/** API contract for Windup Pit's online half (/api/pit). The pit computer's half is in pit/shared/online.ts. */
import type { PitStatus } from "../../../pit/shared/online";

export interface PitPerson {
  userId: string;
  name: string;
  avatar: string | null;
}

export interface PitShift {
  id: string;
  label: string;
  startAt: number;
  endAt: number;
  people: PitPerson[];
}

export interface ShiftInput {
  label?: string;
  startAt: number;
  endAt: number;
  userIds: string[];
}

export interface PitCall {
  id: number;
  name: string;
  at: number;
  /** null while it is being sent, and for good if Slack never answered. */
  ok: boolean | null;
}

export interface PitOverview {
  /** The newest report from a pit computer, or null if none has ever connected. */
  status: PitStatus | null;
  seenAt: number | null;
  /** On now, or still to come. */
  shifts: PitShift[];
  calls: PitCall[];
}

export interface PitDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
}

export interface PitSetup {
  devices: PitDevice[];
  /** null = the pit uses its own list. */
  checklist: string | null;
  /** The list the pit reported using, to start from. */
  pitChecklist: string | null;
  callsOn: boolean;
}

/** The key is in this answer only. */
export interface NewDevice {
  device: PitDevice;
  key: string;
}

export interface MyShift {
  id: string;
  label: string;
  startAt: number;
  endAt: number;
}
