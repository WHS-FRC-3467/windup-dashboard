import type { InternetState, NetworkState, PitState, RobotReport } from "../shared/state.ts";
import { robotAddress, type Config } from "./config.ts";

/** Without a report from the robot link for this long, its data is no longer live. */
export const LINK_TIMEOUT_MS = 3000;

/** Everything the TV shows. Robot data expires on its own, so old values can't look current. */
export class PitStore {
  config: Config;
  internet: InternetState = { online: null, targets: [], checkedAt: null, lastOnlineAt: null };
  network: NetworkState = { robotInterface: null, robotSideAddress: null, internetInterface: null };
  private report: RobotReport | null = null;
  private reportAt = -Infinity;
  private robotLastSeenAt: number | null = null;
  private listeners = new Set<() => void>();
  private clock: () => number;

  constructor(config: Config, clock: () => number = Date.now) {
    this.config = config;
    this.clock = clock;
  }

  setReport(report: RobotReport): void {
    this.report = report;
    this.reportAt = this.clock();
    if (report.codeConnected || report.systemConnected) this.robotLastSeenAt = this.reportAt;
    this.changed();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  changed(): void {
    for (const fn of this.listeners) fn();
  }

  snapshot(): PitState {
    const now = this.clock();
    const linkRunning = now - this.reportAt < LINK_TIMEOUT_MS;
    const r = linkRunning ? this.report : null;
    return {
      now,
      team: this.config.team,
      robotHost: this.config.robotHost ?? robotAddress(this.config.team),
      streamUrl: this.config.streamUrl,
      linkRunning,
      robot: r && (r.codeConnected || r.systemConnected) ? r : null,
      robotLastSeenAt: this.robotLastSeenAt,
      internet: this.internet,
      network: this.network,
    };
  }
}
