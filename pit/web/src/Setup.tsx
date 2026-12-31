import { useState, type FormEvent } from "react";
import { setupChecks, type OnlineState, type PitState, type Tone } from "../../shared/state.ts";
import { send } from "./send.ts";
import { Stream } from "./Stream.tsx";

/** Shifts and call to pit come from Windup Dashboard. Nothing else needs it. */
function dashboardCheck(o: OnlineState | null) {
  const base = { id: "dashboard", label: "Windup Dashboard" };
  if (!o?.connected) return { ...base, tone: "off" as Tone, value: "Not connected", detail: "An admin makes a key under Windup Pit in the dashboard" };
  const copy = o.syncedAt ? `Shifts from ${new Date(o.syncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  if (o.problem) return { ...base, tone: "bad" as Tone, value: "Not answering", detail: [o.problem, copy].filter(Boolean).join(" · ") };
  if (!o.syncedAt) return { ...base, tone: "off" as Tone, value: "Connecting", detail: "" };
  return { ...base, tone: "good" as Tone, value: "Connected", detail: o.callsOn ? "Calls to the pit are on" : "Calls to the pit are off" };
}

const WORD: Record<Tone, string> = { good: "OK", bad: "Fix", off: "–" };

/** Shown while setting up the pit: is everything connected, and does the stream play? */
export function Setup({ state, online, streamOn }: { state: PitState; online: OnlineState | null; streamOn: boolean }) {
  return (
    <div className="setup">
      <section className="setup-stream" aria-label="Event stream">
        <Stream url={state.streamUrl} on={streamOn} />
        <StreamForm url={state.streamUrl} />
        <KeyForm connected={!!online?.connected} />
      </section>
      <ul className="setup-checks" aria-label="Setup checks">
        {[...setupChecks(state), dashboardCheck(online)].map((c) => (
          <li key={c.id} className={`tone-${c.tone}`}>
            <span className="setup-word">{WORD[c.tone]}</span>
            <div>
              <span className="setup-label">{c.label}</span>
              <strong>{c.value}</strong>
              {c.detail && <span className="setup-detail">{c.detail}</span>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function StreamForm({ url }: { url: string }) {
  const [text, setText] = useState(url);
  const [message, setMessage] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch("/api/stream", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: text }),
      });
      const body = await res.json();
      setMessage(res.ok ? "Saved" : body.error);
    } catch {
      setMessage("Not saved: the pit server isn't answering");
    }
    // Back to the number keys.
    (document.activeElement as HTMLElement | null)?.blur();
  };
  return (
    <form className="stream-form" onSubmit={submit}>
      <label htmlFor="stream-url">Stream link</label>
      <input
        id="stream-url"
        value={text}
        placeholder="YouTube video or Twitch channel"
        autoComplete="off"
        onChange={(e) => {
          setText(e.target.value);
          setMessage("");
        }}
        onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
      />
      <button type="submit" className="btn btn-primary">
        Save
      </button>
      <span role="status">{message}</span>
    </form>
  );
}

function KeyForm({ connected }: { connected: boolean }) {
  const [key, setKey] = useState("");
  const [message, setMessage] = useState("");
  const save = async (value: string) => {
    setMessage("Checking…");
    const problem = await send("PUT", "/api/online/key", { key: value });
    setMessage(problem ?? (value ? "Connected" : "Disconnected"));
    if (!problem) setKey("");
    (document.activeElement as HTMLElement | null)?.blur();
  };
  return (
    <form
      className="stream-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save(key);
      }}
    >
      <label htmlFor="dashboard-key">Dashboard key</label>
      {/* Hidden like a password, because people are looking at the TV. */}
      <input
        id="dashboard-key"
        type="password"
        value={key}
        placeholder={connected ? "Saved. Paste a new one to change it" : "Paste the key from Windup Dashboard"}
        autoComplete="off"
        onChange={(e) => {
          setKey(e.target.value);
          setMessage("");
        }}
        onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
      />
      <button type="submit" className="btn btn-primary" disabled={!key.trim()}>
        Connect
      </button>
      {connected && (
        <button type="button" className="btn" onClick={() => save("")}>
          Disconnect
        </button>
      )}
      <span role="status">{message}</span>
    </form>
  );
}
