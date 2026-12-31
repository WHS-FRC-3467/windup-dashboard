import { useState, type FormEvent, type ReactNode } from "react";
import { setupChecks, type FeedState, type OnlineState, type PitState, type Tone } from "../../shared/state.ts";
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

function feedCheck(id: string, label: string, f: FeedState, does: string) {
  const base = { id, label };
  if (!f.hasKey) return { ...base, tone: "off" as Tone, value: "No key yet", detail: does };
  if (f.problem) return { ...base, tone: "bad" as Tone, value: "Not working", detail: f.problem };
  if (f.okAt === null) return { ...base, tone: "off" as Tone, value: "Waiting", detail: "Asks once there is an event" };
  return { ...base, tone: (f.note ? "off" : "good") as Tone, value: f.note ? "Connected, no event" : "Connected", detail: f.note ?? does };
}

/** Shown while setting up the pit: is everything connected, and does the stream play? */
export function Setup({ state, online, streamOn }: { state: PitState; online: OnlineState | null; streamOn: boolean }) {
  const { feeds } = state;
  const checks = [
    ...setupChecks(state),
    feedCheck("nexus", "Nexus", feeds.nexus, "Queue, match times and pit map"),
    feedCheck("tba", "The Blue Alliance", feeds.tba, "Schedule, scores, rankings and stream"),
    dashboardCheck(online),
  ];
  const put = (field: string) => async (value: string) => {
    const { problem, warning } = await putFeeds({ [field]: value });
    return { problem, message: warning ?? "Saved" };
  };
  const putDashboard = async (key: string) => ({ problem: await send("PUT", "/api/online/key", { key }), message: key ? "Connected" : "Disconnected" });
  const event = feeds.event ? `${feeds.event.name ?? feeds.event.key}${feeds.auto ? ", picked by date" : ""}` : "";
  return (
    <div className="setup">
      <section className="setup-stream" aria-label="Event stream and connections">
        <Stream url={state.streamUrl} on={streamOn} />
        <StreamForm key={state.streamFound ? "" : state.streamUrl} url={state.streamFound ? "" : state.streamUrl} found={state.streamFound} />
        <EventForm key={feeds.auto ? "" : feeds.event?.key} code={feeds.auto ? "" : (feeds.event?.key ?? "")} choices={feeds.choices} now={event} save={put("eventKey")} />
        <KeyForm label="Nexus key" from="frc.nexus/api" saved={feeds.nexus.hasKey} save={put("nexusKey")} />
        <KeyForm label="Blue Alliance key" from="thebluealliance.com/account" saved={feeds.tba.hasKey} save={put("tbaKey")} />
        <KeyForm label="Dashboard key" from="Windup Dashboard" saved={!!online?.connected} save={putDashboard} />
        <small className="muted">Event data from Nexus (frc.nexus) and The Blue Alliance (thebluealliance.com)</small>
      </section>
      <ul className="setup-checks" aria-label="Setup checks">
        {checks.map((c) => (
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

/** Like send(), but it also passes on a warning when a key was saved without being checked. */
async function putFeeds(body: object): Promise<{ problem: string | null; warning: string | null }> {
  try {
    const res = await fetch("/api/feeds", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const answer = (await res.json().catch(() => null)) as { error?: string; warning?: string | null } | null;
    return { problem: res.ok ? null : (answer?.error ?? "Not saved. Try again"), warning: answer?.warning ?? null };
  } catch {
    return { problem: "Not saved: the pit server isn't answering", warning: null };
  }
}

/** `found`: The Blue Alliance has a stream for this event, used unless someone types another. */
function StreamForm({ url, found }: { url: string; found: boolean }) {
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
        placeholder={found ? "Found on The Blue Alliance. Paste a link to use another" : "YouTube video or Twitch channel"}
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

type Save = (value: string) => Promise<{ problem: string | null; message: string }>;

/** One label, one box, its buttons, and what happened. */
function SettingForm({ id, label, save, value, setValue, disabled, input, children }: {
  id: string; label: string; save: Save; value: string; setValue: (v: string) => void; disabled?: boolean;
  input: React.InputHTMLAttributes<HTMLInputElement>; children?: (run: (v: string) => void) => ReactNode;
}) {
  const [message, setMessage] = useState("");
  const run = async (v: string) => {
    setMessage("Checking…");
    const { problem, message } = await save(v);
    setMessage(problem ?? message);
    if (!problem && input.type === "password") setValue("");
    (document.activeElement as HTMLElement | null)?.blur();
  };
  return (
    <form
      className="stream-form"
      onSubmit={(e) => {
        e.preventDefault();
        void run(value);
      }}
    >
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={value}
        autoComplete="off"
        {...input}
        onChange={(e) => {
          setValue(e.target.value);
          setMessage("");
        }}
        onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
      />
      <button type="submit" className="btn btn-primary" disabled={disabled}>
        Save
      </button>
      {children?.((v) => void run(v))}
      <span role="status">{message}</span>
    </form>
  );
}

/** Hidden like a password, because people are looking at the TV. */
function KeyForm({ label, from, saved, save }: { label: string; from: string; saved: boolean; save: Save }) {
  const [key, setKey] = useState("");
  return (
    <SettingForm
      id={label.toLowerCase().replaceAll(" ", "-")} label={label} save={save} value={key} setValue={setKey} disabled={!key.trim()}
      input={{ type: "password", placeholder: saved ? "Saved. Paste a new one to change it" : `Paste the key from ${from}` }}
    >
      {(run) =>
        saved && (
          <button type="button" className="btn" onClick={() => run("")}>
            Remove
          </button>
        )
      }
    </SettingForm>
  );
}

function EventForm({ code, choices, now, save }: { code: string; choices: { key: string; name: string }[]; now: string; save: Save }) {
  const [text, setText] = useState(code);
  return (
    <>
      <SettingForm id="event-code" label="Event" save={save} value={text} setValue={setText} disabled={text.trim() === code} input={{ list: "event-codes", placeholder: now || "Picked by date once the Blue Alliance key is in" }}>
        {(run) =>
          code !== "" && (
            <button type="button" className="btn" onClick={() => run("")}>
              Pick by date
            </button>
          )
        }
      </SettingForm>
      <datalist id="event-codes">
        {choices.map((c) => (
          <option key={c.key} value={c.key}>
            {c.name}
          </option>
        ))}
      </datalist>
    </>
  );
}
