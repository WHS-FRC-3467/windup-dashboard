/** The log viewer's first layout: the robot on the field, and the battery. Afterwards it keeps whatever people change. */

/** What `npm run viewer` found in the viewer it installed. */
export interface ViewerInfo {
  /** AdvantageScope Lite's version, which is part of the name it saves its layout under. */
  lite: string;
  /** Names as AdvantageScope shows them, like "2026 Perry" and "FRC:2026 Field". */
  robot: string | null;
  field2d: string | null;
  field3d: string | null;
  /** The robot model's folder in the viewer's assets. */
  robotFolder: string | null;
}

/** What a log is called in the viewer, which goes by the ending. */
export const replayName = (path: string) => path.replace(/\.gz$/, "").replace(/\.wpilogxz$/, ".wpilog");

export const layoutKey = (v: ViewerInfo) => `AdvantageScopeLite/${v.lite}/state`;

export function firstLayout(v: ViewerInfo): unknown {
  const pose = (options: Record<string, string>) => ({
    type: "robot",
    logKey: "/RealOutputs/Odometry/EstimatedPose",
    logType: "Pose2d",
    visible: true,
    options,
  });
  const line = (logKey: string, logType: string, options: Record<string, string>, type = "stepped") => ({ type, logKey, logType, visible: true, options });
  const tab = (type: number, title: string, controllerUUID: string, controller: unknown) => ({ type, title, controller, controllerUUID, renderer: null, controlsHeight: 200 });
  const units = { autoTarget: null, preset: null };
  return {
    sidebar: { width: 300, expanded: [] },
    tabs: {
      selected: 1,
      tabs: [
        { type: 0, title: "", controller: null, controllerUUID: "windup0", renderer: "", controlsHeight: 0 },
        tab(2, "2D Field", "windup1", { sources: [pose({ bumpers: "" })], field: v.field2d ?? "", orientation: 0, size: "large" }),
        tab(3, "3D Field", "windup2", { sources: [pose({ model: v.robot ?? "" })], game: v.field3d ?? "" }),
        tab(1, "Battery", "windup3", {
          leftSources: [line("/SystemStats/BatteryVoltage", "Number", { color: "#2b66a2", size: "normal" })],
          rightSources: [],
          discreteSources: [line("/DriverStation/Enabled", "Boolean", { color: "#3b875a" }, "stripes")],
          leftLockedRange: [5, 13],
          rightLockedRange: null,
          leftUnitConversion: units,
          rightUnitConversion: units,
          leftFilter: 0,
          rightFilter: 0,
          showRobotMode: true,
        }),
      ],
    },
  };
}
