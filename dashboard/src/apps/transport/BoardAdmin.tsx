/** Coordinator panels on the transport board: per-event settings and the parent link. */
import { useEffect, useId, useState } from "react";
import type { EventSettingsPatch, TransportBoard, TransportMode } from "../../../../src/apps/transport/types";
import { api } from "../../api";
import { Badge } from "../../components";
import { fmtDateTime, relative } from "../../format";
import type { Run } from "./pages/Board";
import { ALL_MODES, MODE_LABELS, copyText, fromLocalInput, plural, toLocalInput } from "./shared";

interface PanelProps {
  board: TransportBoard;
  base: string;
  busy: string | null;
  run: Run;
}

export function EventSettingsPanel({ board, base, busy, run }: PanelProps) {
  const ev = board.event;
  const uid = useId();
  const [modes, setModes] = useState<TransportMode[]>(ev.modes);
  const [deadline, setDeadline] = useState(toLocalInput(ev.deadlineAt));
  useEffect(() => setModes(ev.modes), [ev.modes.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setDeadline(toLocalInput(ev.deadlineAt)), [ev.deadlineAt]);

  const patch = (body: EventSettingsPatch, ok: string) => run("settings", () => api(base, { method: "PATCH", body }), ok);
  const modesChanged = modes.slice().sort().join(",") !== ev.modes.slice().sort().join(",");
  const deadlineMs = fromLocalInput(deadline);
  const deadlineChanged = deadlineMs !== null && deadlineMs !== ev.deadlineAt;
  const saving = busy === "settings";

  const toggleEnabled = () => {
    if (ev.enabled && !confirm("Turn transport off for this event? Students won't be able to sign up and won't get reminders.")) return;
    void patch({ enabled: !ev.enabled }, ev.enabled ? "Transport is off for this event." : "Transport is on for this event.");
  };

  return (
    <section className="card" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Event settings</h2>
      <div className="btn-row tr-settings-row">
        <span>
          Transport for this event: <Badge tone={ev.enabled ? "good" : "neutral"}>{ev.enabled ? "On" : "Off"}</Badge>
        </span>
        <button type="button" className="btn btn-small" disabled={!!busy} onClick={toggleEnabled}>
          {ev.enabled ? "Turn off" : "Turn on"}
        </button>
      </div>
      <div className="btn-row tr-settings-row">
        <span>
          Sign-ups: <Badge tone={ev.closed ? "warn" : "good"}>{ev.closed ? "Closed" : "Open"}</Badge>
        </span>
        {ev.locked ? (
          <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => patch({ locked: false }, "Sign-ups reopened.")}>
            Reopen sign-ups
          </button>
        ) : ev.closed ? null : (
          <button
            type="button"
            className="btn btn-small"
            disabled={!!busy}
            onClick={() => confirm("Close sign-ups now? Students can't change their rides until you reopen them.") && patch({ locked: true }, "Sign-ups closed.")}
          >
            Close sign-ups now
          </button>
        )}
      </div>
      {ev.closed && !ev.locked && ev.deadlineAt && ev.deadlineAt < Date.now() && (
        <p className="hint">The deadline has passed. To reopen sign-ups, move the deadline below to a later time.</p>
      )}

      <fieldset>
        <legend>Ways students can travel</legend>
        <div className="tr-checks">
          {ALL_MODES.map((m) => (
            <label key={m} className="checkbox">
              <input
                type="checkbox"
                checked={modes.includes(m)}
                disabled={modes.length === 1 && modes.includes(m)}
                onChange={(e) => setModes(e.target.checked ? [...modes, m] : modes.filter((x) => x !== m))}
              />
              {MODE_LABELS[m]}
            </label>
          ))}
        </div>
        <div className="btn-row">
          <button type="button" className="btn btn-primary btn-small" disabled={!modesChanged || !!busy} onClick={() => patch({ modes }, "Saved the travel options.")}>
            {saving ? "Saving…" : "Save options"}
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={!!busy} onClick={() => patch({ modes: null }, "Back to the rule's travel options.")}>
            Use the rule's default
          </button>
        </div>
      </fieldset>

      <fieldset>
        <legend>Sign-up deadline</legend>
        <div className="input-row">
          <label htmlFor={`${uid}-dl`} className="sr-only">
            Deadline
          </label>
          <input id={`${uid}-dl`} type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
          <button type="button" className="btn btn-primary btn-small" disabled={!deadlineChanged || !!busy} onClick={() => patch({ deadlineAt: deadlineMs }, "Deadline saved.")}>
            Save deadline
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={!!busy} onClick={() => patch({ deadlineAt: null }, "Deadline back to the rule's default.")}>
            Use the rule's default
          </button>
        </div>
        <p className="hint">Currently {ev.deadlineAt ? fmtDateTime(ev.deadlineAt) : "no deadline"}.</p>
      </fieldset>
    </section>
  );
}

export function ParentLinkPanel({ board, base, busy, run, flash }: PanelProps & { flash: (tone: "good" | "bad" | "warn", text: string) => void }) {
  const uid = useId();
  const link = board.parentLink;
  const active = !!link?.active;
  const [url, setUrl] = useState<string | null>(null);

  const create = async (rotate: boolean) => {
    if (rotate && !confirm("Make a new parent link? The old link stops working right away, so send parents the new one.")) return;
    const got: { url?: string } = {};
    const ok = await run(
      "plink",
      async () => {
        const r = await api<{ url: string; board: TransportBoard }>(`${base}/parent-link`, { method: "POST" });
        got.url = r.url;
        return r;
      },
      rotate ? "New parent link made. The old one no longer works." : "Parent link made.",
    );
    if (ok && got.url) {
      setUrl(got.url);
      if (await copyText(got.url)) flash("good", "Parent link made and copied to the clipboard.");
    }
  };

  const revoke = () => {
    if (!confirm("Turn off the parent link? Anyone with it will get “not found”.")) return;
    void run("plink", () => api(`${base}/parent-link`, { method: "DELETE" }), "Parent link turned off.").then((ok) => ok && setUrl(null));
  };

  return (
    <section className="card" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Parent link</h2>
      <p className="muted small">
        A view-only page for parents, no sign-in: buses and cars, drivers, chaperones, times and riders (with slip ✔/✖). It never shows students who haven't answered.
      </p>
      {active ? (
        <p className="small">
          <Badge tone="good">Active</Badge> made {link?.createdAt ? relative(link.createdAt) : "earlier"} · {plural(link?.viewCount ?? 0, "view")}
          {link?.expiresAt && <> · stops working {fmtDateTime(link.expiresAt)}</>}
        </p>
      ) : (
        <p className="small">
          <Badge>No link</Badge>
        </p>
      )}
      {url && (
        <div className="input-row tr-link-row">
          <label htmlFor={`${uid}-url`} className="sr-only">
            Parent link
          </label>
          <input id={`${uid}-url`} type="text" readOnly value={url} className="mono" onFocus={(e) => e.target.select()} />
          <button
            type="button"
            className="btn btn-small"
            onClick={async () => {
              const ok = await copyText(url);
              flash(ok ? "good" : "warn", ok ? "Copied." : "Couldn't copy; select the link and copy it by hand.");
            }}
          >
            Copy
          </button>
        </div>
      )}
      {active && !url && <p className="hint">For safety only a fingerprint of the link is stored, so it can't be shown again. Make a new link if you need to copy it.</p>}
      <div className="btn-row">
        {!active ? (
          <button type="button" className="btn btn-primary btn-small" disabled={!!busy} onClick={() => create(false)}>
            {busy === "plink" ? "Working…" : "Create parent link"}
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => create(true)}>
              {busy === "plink" ? "Working…" : url ? "Rotate link" : "Make a new link to copy"}
            </button>
            <button type="button" className="btn btn-small btn-danger-outline" disabled={!!busy} onClick={revoke}>
              Revoke
            </button>
          </>
        )}
      </div>
    </section>
  );
}
