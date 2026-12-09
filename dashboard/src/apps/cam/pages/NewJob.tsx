import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { PageHeader } from "../../../components";
import { fillWizardSetup, type SetupValues } from "../materials";
import { OnshapeImport, type Imported } from "../OnshapeImport";
import { len, WithCam } from "../shared";

/**
 * The CAM wizard: setup, parts, layout, preview. It is the PenguinCAM wizard, served by the
 * windup-cam service under /cam/x and shown here in a frame. ?part=<id> (repeatable) opens
 * it with stored parts already loaded; ?onshape=<link> (from the panel inside Onshape) fills
 * in the import box, and &face=<face id> (a face selected in that panel) imports that face.
 *
 * Each load of the wizard frame starts the CAM engine; in browser mode that is a copy of
 * Python in this tab, a few hundred MB. Arriving with a face, the frame is held back until the
 * import is over and then opened once with the part in it, rather than opened at once and
 * reloaded when the part arrives, which started a second engine while the first was still
 * loading and ran the browser out of memory.
 */
export function CamNewJobPage() {
  const [params, setParams] = useSearchParams();
  const parts = params.getAll("part");
  const [note, setNote] = useState<string | null>(null);
  const [waitForFace, setWaitForFace] = useState(() => params.getAll("face").length > 0 && !!params.get("onshape"));
  // Thickness and material read from the last part imported, written into the wizard's Setup
  // once it has loaded (each added part reloads the wizard, so this is kept and applied again).
  const [setup, setSetup] = useState<SetupValues | null>(null);
  const filler = useRef<number | null>(null);
  const stopFilling = () => {
    if (filler.current !== null) window.clearInterval(filler.current);
    filler.current = null;
  };
  useEffect(() => stopFilling, []);
  /** The wizard page builds itself after the frame loads (the engine starts first), so keep trying. */
  function fillWhenReady(frame: HTMLIFrameElement) {
    stopFilling();
    if (!setup || (!setup.thicknessInches && !setup.material)) return;
    let tries = 0;
    filler.current = window.setInterval(() => {
      let done = null;
      try {
        done = frame.contentWindow ? fillWizardSetup(frame.contentWindow, setup) : null;
      } catch {
        stopFilling(); // not our page (signed out, say): leave it alone
        return;
      }
      if (done) {
        stopFilling();
        const what = [done.thickness && `thickness ${done.thickness}`, done.material && `material ${done.material}`].filter(Boolean).join(" and ");
        if (what) setNote((n) => (n ? `${n} Filled in ${what} under Setup; check ${what.includes(" and ") ? "them" : "it"} against the actual stock.` : n));
      } else if (++tries > 240) stopFilling();
    }, 500);
  }
  const query = parts.map((p) => `part=${encodeURIComponent(p)}`).join("&");
  const src = `/cam/x/wizard${query ? `?${query}` : ""}`;
  return (
    <>
      <PageHeader title="New job">
        <a className="btn btn-small" href={src} target="_blank" rel="noopener">
          Open full screen
        </a>
      </PageHeader>
      <WithCam>
        {() => (
          <>
            <p className="muted small">
              Add DXF parts, lay them out, preview the toolpath and download the program. Every program made here is kept under History. Check the preview and the header of each file before
              running it.
            </p>
            <OnshapeImport
              initialLink={params.get("onshape") ?? ""}
              initialFaces={params.getAll("face")}
              onFaceSettled={() => setWaitForFace(false)}
              result={params.get("onshape_result")}
              onImported={(got: Imported[]) => {
                // Parts brought in together share a sheet, so a thickness and a material; when
                // they differ, nothing is filled in for that setting.
                const first = got[0];
                const sameThickness = first.thickness !== null && got.every((g) => g.thickness !== null && Math.abs(g.thickness - first.thickness!) < 0.001);
                const thickness = sameThickness ? first.thickness : null;
                const material = got.every((g) => g.material === first.material) ? first.material : null;
                setSetup({ thicknessInches: thickness, material });
                // Reload the wizard with the new parts added to the ones already there.
                const added = got.map((g) => g.part);
                const next = new URLSearchParams();
                for (const id of [...parts.filter((id) => !added.some((a) => a.id === id)), ...added.map((a) => a.id)]) next.append("part", id);
                setParams(next);
                const names = added.length === 1 ? added[0].name : `${added.length} parts (${added.map((a) => a.name).join(", ")})`;
                setNote(
                  `Added ${names} from Onshape.` +
                    (thickness
                      ? ` The model's thickness is ${len(thickness, "mm")} (${len(thickness, "inch")}).`
                      : got.length > 1 && got.some((g) => g.thickness !== null)
                        ? " The parts differ in thickness: enter the stock thickness under Setup."
                        : " Enter the material thickness under Setup."),
                );
              }}
            />
            {note && (
              <div className="alert alert-good" role="status">
                <span>{note}</span>
              </div>
            )}
            {/* key: a new address reloads the frame, which is how added parts appear. */}
            {waitForFace ? (
              <div className="cam-frame cam-frame-wait" role="status">
                <p className="muted">The wizard opens when the face from Onshape has been imported…</p>
              </div>
            ) : (
              <iframe key={src} className="cam-frame" src={src} title="Windup CAM wizard" onLoad={(e) => fillWhenReady(e.currentTarget)} />
            )}
          </>
        )}
      </WithCam>
    </>
  );
}
