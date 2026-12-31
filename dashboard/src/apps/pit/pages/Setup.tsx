import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { NewDevice, PitDevice, PitSetup } from "../../../../../src/apps/pit/types";
import { api, errorMessage } from "../../../api";
import { ErrorBox, Loading, PageHeader, useApi, useFlash } from "../../../components";
import { fmtDate, relative } from "../../../format";

/** Admins: the checklist's items, and which pit computers may sign in. */
export function PitSetupPage() {
  const { data, error, loading, reload } = useApi<PitSetup>("/api/pit/setup");
  const flash = useFlash();
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox message={error ?? "Couldn't load the setup."} onRetry={reload} />;
  const done = (text: string) => {
    flash.show("good", text);
    reload();
  };
  const fail = (e: unknown) => flash.show("bad", errorMessage(e));
  return (
    <>
      <PageHeader title="Checklist and pit computer" />
      {flash.node}
      <Checklist setup={data} onDone={done} onError={fail} />
      <Devices devices={data.devices} onDone={done} onError={fail} />
      <section className="card" aria-labelledby="pit-calls-h">
        <h2 id="pit-calls-h">Call to pit</h2>
        <p>
          {data.callsOn ? "On. The pit TV can post in the pit channel and mention one person at a time." : "Off. The pit TV can't send anything to Slack."}{" "}
          <Link to="/settings#s-pit">Change it in Settings</Link>
        </p>
      </section>
    </>
  );
}

interface PartProps {
  onDone: (text: string) => void;
  onError: (e: unknown) => void;
}

function Checklist({ setup, onDone, onError }: PartProps & { setup: PitSetup }) {
  const [text, setText] = useState(setup.checklist ?? setup.pitChecklist ?? "");
  const [busy, setBusy] = useState(false);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("/api/pit/checklist", { method: "PUT", body: { source: text } });
      onDone("Checklist saved. The pit gets it within a minute of being online.");
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={save} aria-labelledby="pit-list-h">
      <h2 id="pit-list-h">Match checklist</h2>
      {setup.checklist === null && (
        <p className="muted">
          {setup.pitChecklist ? "This is the list the pit uses now. Once you save it here, it's changed here and not on the TV." : "The pit uses its own list until you save one here."}
        </p>
      )}
      <div className="field">
        <label htmlFor="pit-list">One item per line. End a line with : to make it a heading.</label>
        <textarea id="pit-list" rows={16} maxLength={10_000} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      <button type="submit" className="btn btn-primary" disabled={busy || !text.trim() || text === setup.checklist}>
        {busy ? "Saving…" : "Save checklist"}
      </button>
    </form>
  );
}

function Devices({ devices, onDone, onError }: PartProps & { devices: PitDevice[] }) {
  const [name, setName] = useState("Pit computer");
  const [made, setMade] = useState<NewDevice | null>(null);
  const [copied, setCopied] = useState(false);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    try {
      setMade(await api<NewDevice>("/api/pit/devices", { method: "POST", body: { name } }));
      setCopied(false);
      onDone("Key made.");
    } catch (err) {
      onError(err);
    }
  };
  const remove = async (d: PitDevice) => {
    if (!confirm(`Disconnect ${d.name}? Its key stops working right away.`)) return;
    try {
      await api(`/api/pit/devices/${encodeURIComponent(d.id)}`, { method: "DELETE" });
      if (made?.device.id === d.id) setMade(null);
      onDone(`${d.name} disconnected.`);
    } catch (err) {
      onError(err);
    }
  };
  return (
    <section className="card" aria-labelledby="pit-computer-h">
      <h2 id="pit-computer-h">Pit computer</h2>
      {devices.length > 0 && (
        <ul className="home-list">
          {devices.map((d) => (
            <li key={d.id} className="pit-device">
              <span>
                {d.name} <span className="muted small">· {d.lastSeenAt ? `last online ${relative(d.lastSeenAt)}` : `never connected, made ${fmtDate(d.createdAt)}`}</span>
              </span>
              <button type="button" className="btn btn-small" onClick={() => remove(d)}>
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
      {made && (
        <div className="alert alert-good pit-key" role="status">
          <p>
            <strong>Copy this key now. It isn't shown again.</strong> On the pit TV, press 0 for Setup and paste it into “Dashboard key”.
          </p>
          <span className="input-row">
            <input type="text" className="mono" readOnly aria-label="Dashboard key" value={made.key} onFocus={(e) => e.target.select()} />
            <button type="button" className="btn btn-small" onClick={() => navigator.clipboard.writeText(made.key).then(() => setCopied(true), onError)}>
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
        </div>
      )}
      <form className="input-row" onSubmit={add}>
        <input type="text" aria-label="Name" required maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn">
          Make a key
        </button>
      </form>
    </section>
  );
}
