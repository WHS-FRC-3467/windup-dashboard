import { Link } from "react-router-dom";
import { NumberInput, TextInput } from "./fields";
import type { Path } from "./yamlDoc";
import type { NavNode } from "./SettingsNav";

export interface CamSettingsProps {
  cam: any;
  /** The CAM app's hub switch is off (settings still save, nothing runs). */
  appOff: boolean;
  set: (path: Path, value: unknown) => void;
}

export function camNavNodes(): NavNode[] {
  return [
    { id: "s-cam-storage", label: "Stored files" },
    { id: "s-cam-drive", label: "Google Drive folder" },
    { id: "s-cam-claude", label: "Claude connector" },
  ];
}

/** Editor for the `cam:` block (Windup CAM). The machine config itself is edited in the app. */
export function CamSettingsEditor({ cam, appOff, set }: CamSettingsProps) {
  const path = (...rest: Path): Path => ["cam", ...rest];
  return (
    <>
      <h2 className="settings-group" id="s-cam">
        Windup CAM
      </h2>
      {appOff && <p className="muted small">CAM is switched off in Hub apps (under General). You can set it up here first; nothing runs until it's switched on.</p>}
      <p className="muted small">
        Machines, materials, feeds and speeds are not here: they are in the app, under <Link to="/cam/config">Windup CAM → Machine config</Link>.
      </p>

      <section className="card" id="s-cam-storage">
        <h3>Stored files</h3>
        <NumberInput
          label="Storage limit (MB)"
          value={cam?.storage_limit_mb}
          onChange={(v) => set(path("storage_limit_mb"), v)}
          placeholder="500"
          min={10}
          max={900}
          step={50}
          hint="DXF parts, G-code and preview images are kept until they add up to this. Then the oldest files are removed first (programs and images before part DXFs). The job stays in History and can be generated again while its parts are kept. Cloudflare's free allowance is 1 GB."
        />
      </section>

      <section className="card" id="s-cam-drive">
        <h3>Google Drive folder</h3>
        <TextInput
          label="Folder id for saved programs"
          mono
          value={cam?.drive_folder_id}
          onChange={(v) => set(path("drive_folder_id"), v.trim())}
          placeholder="The id from the folder's URL"
          hint="“Save to Drive” puts a program in this Shared Drive folder using the dashboard's service account, which must be a Content manager of that drive. Empty: saving to Drive is off. Files in Drive are never removed by the storage limit."
        />
      </section>

      <section className="card" id="s-cam-claude">
        <h3>Claude connector</h3>
        <NumberInput
          label="Longest G-code sent to Claude (characters)"
          value={cam?.claude_gcode_max_chars}
          onChange={(v) => set(path("claude_gcode_max_chars"), v)}
          placeholder="60000"
          min={1000}
          max={400000}
          step={10000}
          hint="A longer program is not sent in full; Claude gets a summary and a link to the job instead. The CAM tools themselves are switched on under General → Claude connector."
        />
      </section>
    </>
  );
}
