import { useEffect, useId, useState } from "react";
import type { PartDto } from "../../../../src/apps/cam/types";
import { api, ApiError, errorMessage } from "../../api";
import { useApi, useFlash } from "../../components";
import { API } from "./shared";

interface Status {
  configured: boolean;
  connected: boolean;
}
interface OnshapePart {
  bodyId: string;
  name: string;
  flatFaces: number;
}

const RESULT_TEXT: Record<string, ["good" | "bad" | "warn", string]> = {
  connected: ["good", "Onshape is connected."],
  declined: ["warn", "Onshape was not connected: the request was cancelled there."],
  expired: ["warn", "That sign-in attempt expired. Connect again."],
  failed: ["bad", "Onshape did not accept the sign-in. Connect again."],
  not_set_up: ["warn", "Onshape import is not set up yet."],
};

/**
 * Import a part straight from an Onshape Part Studio: connect once, paste the tab's address
 * (or arrive from the Onshape panel with it filled in), pick the part. The part's largest
 * flat face is exported as a DXF and added to the job.
 */
export function OnshapeImport({ initialLink, result, onImported }: { initialLink: string; result: string | null; onImported: (part: PartDto, thicknessInches: number | null) => void }) {
  const status = useApi<Status>(`${API}/onshape/status`);
  const flash = useFlash();
  const [link, setLink] = useState(initialLink);
  const [parts, setParts] = useState<OnshapePart[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(!!initialLink || !!result);
  const linkId = useId();

  useEffect(() => {
    const r = result ? RESULT_TEXT[result] : null;
    if (r) flash.show(r[0], r[1]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  if (!status.data?.configured) return null;
  const connected = status.data.connected;
  const connectHref = `/cam/x/onshape/connect?redirect=${encodeURIComponent(`/cam/new${link ? `?onshape=${encodeURIComponent(link)}` : ""}`)}`;

  function failed(e: unknown) {
    if (e instanceof ApiError && e.code === "onshape_reconnect") status.reload();
    flash.show("bad", errorMessage(e));
  }

  async function find() {
    setBusy("find");
    setParts(null);
    try {
      const out = await api<{ link: string; parts: OnshapePart[] }>(`${API}/onshape/parts`, { method: "POST", body: { link } });
      setLink(out.link);
      setParts(out.parts);
      if (!out.parts.length) flash.show("warn", "That Part Studio has no parts.");
    } catch (e) {
      failed(e);
    } finally {
      setBusy(null);
    }
  }

  async function bring(p: OnshapePart) {
    setBusy(p.bodyId);
    try {
      const out = await api<{ part: PartDto; thickness: number | null }>(`${API}/onshape/import`, { method: "POST", body: { link, bodyId: p.bodyId } });
      onImported(out.part, out.thickness);
    } catch (e) {
      failed(e);
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    try {
      await api(`${API}/onshape/disconnect`, { method: "POST" });
      setParts(null);
      status.reload();
    } catch (e) {
      failed(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <h2>
        <button type="button" className="btn-link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"} Import a part from Onshape
        </button>
      </h2>
      {flash.node}
      {open &&
        (connected ? (
          <>
            <p className="muted small">Paste the address of a Part Studio tab. The part's largest flat face comes in as a DXF. Flat plates only; nothing is changed in Onshape.</p>
            <div className="toolbar">
              <label className="inline-field" htmlFor={linkId}>
                Part Studio link
              </label>
              <input id={linkId} className="cam-link" type="url" value={link} placeholder="https://cad.onshape.com/documents/…/w/…/e/…" spellCheck={false} onChange={(e) => (setLink(e.target.value), setParts(null))} />
              <button type="button" className="btn btn-small btn-primary" disabled={busy !== null || !link.trim()} onClick={find}>
                {busy === "find" ? "Looking…" : "Find parts"}
              </button>
              <button type="button" className="btn btn-small btn-ghost" disabled={busy !== null} onClick={disconnect}>
                Disconnect Onshape
              </button>
            </div>
            {parts && parts.length > 0 && (
              <ul className="cam-onshape-parts">
                {parts.map((p) => (
                  <li key={p.bodyId}>
                    <span>{p.name}</span>
                    {p.flatFaces > 0 ? (
                      <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => bring(p)}>
                        {busy === p.bodyId ? "Importing…" : "Add to job"}
                      </button>
                    ) : (
                      <span className="muted small">no flat face</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p>
            <a className="btn btn-small btn-primary" href={connectHref}>
              Connect Onshape
            </a>{" "}
            <span className="muted small">One time. Windup CAM asks to read your documents and never changes them.</span>
          </p>
        ))}
    </section>
  );
}
