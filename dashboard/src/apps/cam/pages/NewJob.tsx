import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PageHeader } from "../../../components";
import { OnshapeImport } from "../OnshapeImport";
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
  const [waitForFace, setWaitForFace] = useState(() => !!(params.get("face") && params.get("onshape")));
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
              initialFace={params.get("face")}
              onFaceSettled={() => setWaitForFace(false)}
              result={params.get("onshape_result")}
              onImported={(part, thickness) => {
                // Reload the wizard with the new part added to the ones already there.
                const next = new URLSearchParams();
                for (const id of [...parts.filter((id) => id !== part.id), part.id]) next.append("part", id);
                setParams(next);
                setNote(
                  `Added ${part.name} from Onshape.` +
                    (thickness ? ` The model's thickness is ${len(thickness, "mm")} (${len(thickness, "inch")}): enter it under Setup, it is not filled in for you.` : " Enter the material thickness under Setup."),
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
              <iframe key={src} className="cam-frame" src={src} title="Windup CAM wizard" />
            )}
          </>
        )}
      </WithCam>
    </>
  );
}
