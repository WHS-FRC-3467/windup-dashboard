import { useSearchParams } from "react-router-dom";
import { PageHeader } from "../../../components";
import { WithCam } from "../shared";

/**
 * The CAM wizard: setup, parts, layout, preview. It is the PenguinCAM wizard, served by the
 * windup-cam service under /cam/x and shown here in a frame. ?part=<id> (repeatable) opens
 * it with stored parts already loaded.
 */
export function CamNewJobPage() {
  const [params] = useSearchParams();
  const parts = params.getAll("part");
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
            <iframe className="cam-frame" src={src} title="Windup CAM wizard" />
          </>
        )}
      </WithCam>
    </>
  );
}
