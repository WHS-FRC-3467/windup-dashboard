import { useState, type FormEvent } from "react";
import { setupChecks, type PitState, type Tone } from "../../shared/state.ts";
import { embedUrl } from "../../shared/stream.ts";

const WORD: Record<Tone, string> = { good: "OK", bad: "Fix", off: "–" };

/** Shown while setting up the pit: is everything connected, and does the stream play? */
export function Setup({ state, streamOn }: { state: PitState; streamOn: boolean }) {
  return (
    <div className="setup">
      <section className="setup-stream" aria-label="Event stream">
        <Stream url={state.streamUrl} on={streamOn} />
        <StreamForm url={state.streamUrl} />
      </section>
      <ul className="setup-checks" aria-label="Setup checks">
        {setupChecks(state).map((c) => (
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

function Stream({ url, on }: { url: string; on: boolean }) {
  const src = embedUrl(url, window.location.hostname);
  if (!on) return <div className="stream-box">Video is off. Press V to turn it on.</div>;
  if (!src) return <div className="stream-box">Paste a stream link below to test the video.</div>;
  return (
    <iframe
      className="stream-box"
      src={src}
      title="Event stream"
      allow="autoplay; encrypted-media; fullscreen"
      referrerPolicy="strict-origin-when-cross-origin"
    />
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
