/**
 * Settings → General → "Slack test messages": save one Slack account as the test recipient and send
 * it sample DMs, to confirm the bot can message people without switching any app's messages on.
 * The recipient is saved right away in the dashboard's database (GET/PUT /api/config/test-dm); it
 * is not part of the settings saved on GitHub. "Send test DMs" is POST /api/config/test-dm.
 */
import { useEffect, useId, useState } from "react";
import type { TestDmResult, TestDmSettings } from "../../../src/api/types";
import { api, errorMessage } from "../api";
import { ErrorBox } from "../components";

const ID = /^[UW][A-Z0-9]{5,20}$/;

export function TestDm() {
  const id = useId();
  const [saved, setSaved] = useState<TestDmSettings["recipient"] | undefined>(undefined);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"save" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TestDmResult | null>(null);

  useEffect(() => {
    api<TestDmSettings>("/api/config/test-dm")
      .then((s) => {
        setSaved(s.recipient);
        setText(s.recipient?.userId ?? "");
      })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  const typed = text.trim().toUpperCase();
  const changed = typed !== (saved?.userId ?? "");
  const valid = typed === "" || ID.test(typed);

  const save = async () => {
    setBusy("save");
    setError(null);
    setResult(null);
    try {
      const s = await api<TestDmSettings>("/api/config/test-dm", { method: "PUT", body: { userId: typed || null } });
      setSaved(s.recipient);
      setText(s.recipient?.userId ?? "");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const send = async () => {
    setBusy("send");
    setError(null);
    setResult(null);
    try {
      setResult(await api<TestDmResult>("/api/config/test-dm", { method: "POST" }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="card" id="s-test-dm">
      <h3>Slack test messages</h3>
      <p className="muted small">
        Send sample DMs to one Slack account to confirm the bot can message people. Nobody else is messaged, and this works while an app's own messages are switched
        off. The account is kept privately in the dashboard's database; it is never written to the copy of the settings saved on GitHub.
      </p>
      <div className="field">
        <label htmlFor={id}>Send test DMs to (Slack member id)</label>
        <div className="group-test-row">
          <input
            id={id}
            className="mono"
            value={text}
            placeholder="U012AB3CD"
            autoComplete="off"
            spellCheck={false}
            disabled={saved === undefined}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && changed && valid && !busy && void save()}
          />
          <button type="button" className="btn btn-small" disabled={!changed || !valid || !!busy || saved === undefined} onClick={save}>
            {busy === "save" ? "Saving…" : typed === "" && saved ? "Clear" : "Save"}
          </button>
          <button type="button" className="btn btn-small btn-primary" disabled={!saved || changed || !!busy} onClick={send}>
            {busy === "send" ? "Sending…" : "Send test DMs"}
          </button>
        </div>
        <p className="hint">
          {!valid
            ? "A Slack member id starts with U or W, like U012AB3CD. In Slack: open the profile, ⋮, Copy member ID."
            : changed
              ? "Save the account first. This saves right away, apart from the Save button at the bottom of the page."
              : saved
                ? `Saved${saved.name ? `: ${saved.name}` : " (not on the roster, so no name to show)"}. Sends one DM now and four samples within a minute or two.`
                : "In Slack: open the person's profile, ⋮, Copy member ID."}
        </p>
      </div>
      {error && <ErrorBox message={error} />}
      {result && (
        <div aria-live="polite">
          {result.ok ? (
            <p className="alert alert-good">
              Slack accepted the first DM.{" "}
              {result.queued > 0
                ? `${result.queued} sample messages are queued and arrive within a minute or two. They also show in Activity with “Show bot DMs” ticked.`
                : (result.hint ?? "The samples were not queued.")}
            </p>
          ) : (
            <p className="alert alert-warn">
              <span>
                Slack did not accept the DM{result.error ? <> (<code>{result.error}</code>)</> : null}. {result.hint ?? "Check the member id and the bot's Slack permissions."}
              </span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
