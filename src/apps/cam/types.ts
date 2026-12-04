/**
 * Windup CAM: shared types. The DTOs are what /api/cam returns (the dashboard imports them);
 * the Worker* types are the JSON contract of the windup-cam Python Worker (cam_core.py in
 * WHS-FRC-3467/PenguinCAM). Lengths are inches unless a field says otherwise.
 */

export type CamMode = "2d" | "2.5d" | "tube";
export type OutputUnits = "inch" | "mm";
export type ProgramRole = "single" | "interior" | "exterior";
export type PartSource = "upload" | "onshape" | "claude";
export type JobSource = "web" | "claude";

/** A length: a number of inches, or text with a unit such as "6mm". */
export type Length = number | string;

export interface SkimSetting {
  enabled: boolean;
  depth?: Length;
  position?: "first" | "last";
}

// ---------------------------------------------------------------------------
// windup-cam Worker contract
// ---------------------------------------------------------------------------

export interface WorkerError {
  ok: false;
  error: string;
  errors?: { part_index: number | null; name: string | null; error: string }[];
}

export interface WorkerMachine {
  name: string;
  controller: string | null;
  x_max: number | null;
  y_max: number | null;
  z_max: number | null;
  tool: number;
  tool_text: string;
  output_units: OutputUnits;
  dwell_units: "seconds" | "milliseconds";
  coolant: string | null;
  has_park_position: boolean;
  skim: { enabled: boolean; depth: number; position: "first" | "last" };
  tabs_enabled: boolean;
  pause_before_perimeter: boolean;
  materials: { id: string; name: string; complete: boolean; spindle_speed: number | null; feed_rate: number | null; plunge_rate: number | null }[];
}

export interface WorkerDescribe {
  ok: true;
  api_version: number;
  warnings: string[];
  using_defaults: boolean;
  team_number: number;
  team_name: string;
  default_machine: string;
  machines: Record<string, WorkerMachine>;
}

export interface WorkerOutline {
  ok: true;
  name: string;
  bytes: number;
  width: number;
  height: number;
  outline: [number, number][];
  holes: { cx: number; cy: number; r: number }[];
  inner: [number, number][][];
  num_holes: number;
  num_pockets: number;
  layers: number;
}

export interface WorkerProgram {
  role: ProgramRole;
  filename: string;
  gcode: string;
  cycle_time: string | null;
  cycle_time_seconds: number | null;
  total_lines: number | null;
}

export interface WorkerGenerate {
  ok: true;
  mode: CamMode;
  split: boolean;
  programs: WorkerProgram[];
  output_units: OutputUnits;
  warnings: string[];
  cycle_time: string | null;
  cycle_time_seconds: number | null;
  stock: { width: number; height: number } | null;
  parts: { index: number; name: string; place_x: number; place_y: number; rotation: number; bbox: { minX: number; minY: number; maxX: number; maxY: number }; num_holes: number; num_pockets: number }[] | null;
  settings: {
    machine_id: string;
    machine_name: string;
    material: string;
    thickness: number;
    tool_diameter: number;
    tab_spacing: number;
    /** Newer engines only. */
    tabs?: boolean;
    cutouts?: CutoutMode;
    spindle_speed: number;
    feed_rate: number;
    plunge_rate: number;
    material_top: number;
    cut_depth: number;
  };
}

// ---------------------------------------------------------------------------
// Dashboard API (/api/cam)
// ---------------------------------------------------------------------------

export interface CamMeta {
  /** False until Windup CAM can run (docs/CAM_PLAN.md). */
  ready: boolean;
  /** "worker": the windup-cam service generates. "browser": this browser does (see `engine`). */
  mode: "worker" | "browser" | "none";
  /** Browser mode: where the engine bundle is served from, and its version. */
  engine: { version: string; base: string; worker: string } | null;
  /** Whether Onshape import can be offered (the Onshape OAuth application is set up). */
  onshape: boolean;
  /** What is missing when not ready, for admins. */
  missing: string[];
  isAdmin: boolean;
  driveEnabled: boolean;
  storage: { usedBytes: number; limitBytes: number; files: number; parts: number };
  /** Whether a team CAM config is saved (otherwise the generator's built-in defaults apply). */
  hasConfig: boolean;
}

export interface PartDto {
  id: string;
  name: string;
  source: PartSource;
  /** Onshape link the part came from, if any. */
  sourceRef: string | null;
  bytes: number;
  width: number | null;
  height: number | null;
  numHoles: number | null;
  numPockets: number | null;
  createdByName: string;
  createdAt: number;
  /** False when cleanup removed the DXF; the part can no longer be generated from. */
  hasFile: boolean;
}

export interface JobFileDto {
  id: string;
  kind: "gcode" | "render";
  role: string;
  filename: string;
  bytes: number;
  totalLines: number | null;
  /** False when cleanup removed the body. */
  hasFile: boolean;
  savedToDrive: boolean;
}

export interface JobPartDto {
  partId: string;
  name: string;
  placeX: number;
  placeY: number;
  rotation: number;
  mirror: boolean;
  hasFile: boolean;
}

export interface JobDto {
  id: string;
  name: string;
  mode: CamMode;
  machineId: string | null;
  machineName: string | null;
  material: string | null;
  outputUnits: OutputUnits;
  split: boolean;
  skim: boolean;
  warnings: string[];
  cycleTimeSeconds: number | null;
  stock: { width: number; height: number } | null;
  source: JobSource;
  /** Where the program was computed: the windup-cam service, or the maker's own browser. */
  engine: "worker" | "browser";
  createdByName: string;
  createdAt: number;
  /** The settings the job ran with (inches), as stored for regeneration. */
  settings: Record<string, unknown>;
  parts: JobPartDto[];
  files: JobFileDto[];
  /** True when every part still has its DXF, so the job can be generated again. */
  canRegenerate: boolean;
}

export interface CamSettingsDto {
  yaml: string;
  updatedByName: string | null;
  updatedAt: number | null;
  /** The config as the generator reads it; null when the CAM service is not set up. */
  summary: WorkerDescribe | null;
  /** Why the stored config could not be read, if it could not. */
  error: string | null;
}

/** One part of a job request: a stored part, or DXF text to store. */
export interface JobPartInput {
  partId?: string;
  name?: string;
  dxf?: string;
  placeX?: number;
  placeY?: number;
  rotation?: number;
  mirror?: boolean;
}

export type CutoutMode = "auto" | "clear" | "contour";

export interface JobInput {
  name?: string;
  mode?: CamMode;
  machineId?: string;
  material?: string;
  thickness?: Length;
  toolDiameter?: Length;
  tabSpacing?: Length;
  /** Hold-down tabs on the perimeter; default: the machine's setting. Not for tubes. */
  tabs?: boolean;
  /** Through-cut holes and pockets: by size (default), all cleared, or all contoured. */
  cutouts?: CutoutMode;
  /** "machine" uses the machine profile's own output units. */
  outputUnits?: "machine" | OutputUnits;
  split?: boolean;
  skim?: SkimSetting;
  tube?: { height?: Length; squareEnd?: boolean; cutToLength?: boolean };
  /** "YYYY-MM-DD HH:MM:SS" in the user's time zone; defaults to now in the team's time zone. */
  timestamp?: string;
  parts: JobPartInput[];
}

export interface JobResult {
  job: JobDto;
  /** Programs in run order, with their text. */
  programs: { fileId: string; role: ProgramRole; filename: string; gcode: string; cycleTime: string | null; cycleTimeSeconds: number | null }[];
  outputUnits: OutputUnits;
  warnings: string[];
  cycleTime: string | null;
  cycleTimeSeconds: number | null;
  stock: { width: number; height: number } | null;
  parts: WorkerGenerate["parts"];
}
