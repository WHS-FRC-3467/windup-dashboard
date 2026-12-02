import { useEffect, useId, useState } from "react";
import type { CamMeta, CamSettingsDto, WorkerDescribe } from "../../../../../src/apps/cam/types";
import { callEngine } from "../engine";
import { api, errorMessage } from "../../../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useFlash, useIsAdmin } from "../../../components";
import { fmtDateTime } from "../../../format";
import { API, WithCam } from "../shared";

/**
 * The team CAM config: machines, materials, feeds and speeds, tabs and skim defaults, as a
 * PenguinCAM version 2 YAML file. Everyone on staff can read it; admins change it. The
 * generator checks it before it is saved.
 */
export function CamConfigPage() {
  return (
    <>
      <PageHeader title="Machine config" />
      <WithCam>{(meta) => <ConfigEditor meta={meta} />}</WithCam>
    </>
  );
}

function ConfigEditor({ meta }: { meta: CamMeta }) {
  const { data, error, loading, reload, setData } = useApi<CamSettingsDto>(`${API}/settings`);
  const isAdmin = useIsAdmin();
  const flash = useFlash();
  const [yaml, setYaml] = useState("");
  const [checked, setChecked] = useState<WorkerDescribe | null>(null);
  const [busy, setBusy] = useState<"check" | "save" | null>(null);
  const areaId = useId();

  useEffect(() => {
    if (data) setYaml(data.yaml);
  }, [data]);

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox message={error} onRetry={reload} />;
  if (!data) return null;
  const dirty = yaml !== data.yaml;
  const summary = checked ?? data.summary;

  /** Ask the generator what it reads in the text: on the server, or in this browser. */
  async function describe(): Promise<WorkerDescribe> {
    if (meta.mode !== "browser" || !meta.engine) return api<WorkerDescribe>(`${API}/settings/check`, { method: "POST", body: { yaml } });
    const out = await callEngine<WorkerDescribe | { ok: false; error: string }>(meta.engine, "describe_config", { config_yaml: yaml });
    if (!out.ok) throw new Error(out.error);
    return out;
  }

  async function check() {
    setBusy("check");
    try {
      setChecked(await describe());
      flash.show("good", "The generator accepts this config. It is not saved yet.");
    } catch (e) {
      setChecked(null);
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    setBusy("save");
    try {
      // In browser mode the generator's check runs here, and what it read is saved with the file.
      const summary = meta.mode === "browser" ? await describe() : undefined;
      const saved = await api<CamSettingsDto>(`${API}/settings`, { method: "PUT", body: { yaml, summary } });
      setData(saved);
      setChecked(null);
      flash.show("good", "Saved. New jobs use this config.");
    } catch (e) {
      flash.show("bad", errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <p className="muted small">
        Machines, materials, feeds and speeds, tabs and skim-pass defaults. Lengths are inches unless they carry a unit, like <span className="mono">4mm</span>. The generator checks the file
        before it is saved, and every job made after a save uses it.
      </p>
      {flash.node}
      {data.error && <ErrorBox message={`The saved config could not be read: ${data.error}`} />}
      {!data.yaml && <div className="alert alert-warn">No team config is saved yet, so jobs use the generator's built-in defaults (a generic router, inches). Paste the team's config below.</div>}

      {summary && (
        <section className="card">
          <h2>
            {checked ? "What the generator sees in the text below" : "In use now"} {checked && <Badge tone="info">not saved</Badge>}
          </h2>
          <p className="small">
            Team {summary.team_number} ({summary.team_name}){summary.using_defaults && " · built-in defaults"}
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Machine</th>
                  <th scope="col">Controller</th>
                  <th scope="col">Output</th>
                  <th scope="col">Bed</th>
                  <th scope="col">Default tool</th>
                  <th scope="col">Materials</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(summary.machines).map(([id, m]) => (
                  <tr key={id}>
                    <th scope="row">
                      {m.name}
                      {id === summary.default_machine && (
                        <>
                          {" "}
                          <Badge tone="good">default</Badge>
                        </>
                      )}
                      <span className="muted small block mono">{id}</span>
                    </th>
                    <td>{m.controller ?? "—"}</td>
                    <td>
                      {m.output_units === "mm" ? "mm (G21)" : "inches (G20)"}
                      <span className="muted small block">
                        dwell in {m.dwell_units}
                        {m.coolant ? `, coolant ${m.coolant}` : ", no coolant codes"}
                        {m.has_park_position ? ", parks with G53" : ""}
                      </span>
                    </td>
                    <td>{m.x_max !== null && m.y_max !== null ? `${m.x_max} × ${m.y_max} in` : "—"}</td>
                    <td>{m.tool_text}</td>
                    <td>{m.materials.map((x) => x.name).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {summary.warnings.length > 0 && (
            <ul className="small">
              {summary.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="card">
        <h2>
          <label htmlFor={areaId}>Config file (YAML)</label>
        </h2>
        {data.updatedAt && (
          <p className="muted small">
            Last saved {fmtDateTime(data.updatedAt)} by {data.updatedByName}.
          </p>
        )}
        <textarea
          id={areaId}
          className="mono cam-yaml"
          value={yaml}
          readOnly={!isAdmin}
          spellCheck={false}
          rows={28}
          onChange={(e) => {
            setYaml(e.target.value);
            setChecked(null);
          }}
        />
        {isAdmin ? (
          <p className="cam-actions">
            <button type="button" className="btn" disabled={busy !== null || !yaml.trim()} onClick={check}>
              {busy === "check" ? "Checking…" : "Check"}
            </button>
            {/* Browser mode with no stored summary yet: saving again records what the generator reads. */}
            <button type="button" className="btn btn-primary" disabled={busy !== null || !(dirty || (meta.mode === "browser" && !data.summary && !!yaml.trim()))} onClick={save}>
              {busy === "save" ? "Saving…" : "Save"}
            </button>
            {dirty && (
              <button type="button" className="btn btn-ghost" disabled={busy !== null} onClick={() => (setYaml(data.yaml), setChecked(null))}>
                Discard changes
              </button>
            )}
          </p>
        ) : (
          <p className="muted small">Only admins can change this.</p>
        )}
      </section>
    </>
  );
}
