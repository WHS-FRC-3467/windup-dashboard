/**
 * Settings → General → "Staff Slack accounts": which Slack account each mentor and admin gets DMs
 * at (src/auth/staffSlack.ts). Mentors can connect their own from the account menu (Sign in with
 * Slack); here an admin sees everyone and can set or remove a link by Slack member id. Saved right
 * away in the dashboard's database (GET/PUT /api/config/staff-slack), never in the settings on GitHub.
 */
import { useEffect, useId, useState } from "react";
import type { StaffSlackAccount, StaffSlackBulkResult, StaffSlackSettings } from "../../../src/api/types";
import { api, errorMessage } from "../api";
import { ErrorBox } from "../components";

const ID = /^[UW][A-Z0-9]{5,20}$/;

const HOW: Record<StaffSlackAccount["source"], string> = {
  slack_signin: "Connected by them",
  admin: "Set by an admin",
  email: "Same email in Slack",
};

export function StaffSlack() {
  const emailId = useId();
  const userIdId = useId();
  const [data, setData] = useState<StaffSlackSettings | null>(null);
  const [email, setEmail] = useState("");
  const [userId, setUserId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bulk, setBulk] = useState("");
  const [bulkResult, setBulkResult] = useState<StaffSlackBulkResult | null>(null);
  const bulkId = useId();

  const linkMany = async () => {
    setBusy(true);
    setError(null);
    setBulkResult(null);
    try {
      const r = await api<StaffSlackBulkResult>("/api/config/staff-slack/bulk", { method: "POST", body: { text: bulk } });
      setData(r);
      setBulkResult(r);
      setBulk(r.skipped.join("\n"));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    api<StaffSlackSettings>("/api/config/staff-slack")
      .then(setData)
      .catch((e) => setError(errorMessage(e)));
  }, []);

  const put = async (body: { email: string; userId: string | null }) => {
    setBusy(true);
    setError(null);
    try {
      setData(await api<StaffSlackSettings>("/api/config/staff-slack", { method: "PUT", body }));
      setEmail("");
      setUserId("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const typedEmail = email.trim().toLowerCase();
  const typedId = userId.trim().toUpperCase();
  const valid = /^[^@\s]+@[^@\s]+$/.test(typedEmail) && ID.test(typedId);
  const missing = data?.staff.filter((s) => !s.slack).length ?? 0;

  return (
    <section className="card" id="s-staff-slack">
      <h3>Staff Slack accounts</h3>
      <p className="muted small">
        The Slack account each mentor and admin gets messages at, for example about part requests. Someone whose Slack email is the same as their Google sign-in is
        found on their own. Anyone else can open the account menu (top right) and choose <strong>Connect Slack</strong>, or you can set their Slack member id here.
        Kept privately in the dashboard's database, never in the settings saved on GitHub.
      </p>
      {data && (
        <>
          {missing > 0 && (
            <p className="alert alert-warn">
              {missing} {missing === 1 ? "person has" : "people have"} no Slack account, so the dashboard can't message them.
            </p>
          )}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Google sign-in</th>
                  <th scope="col">Slack account</th>
                  <th scope="col">How</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.staff.map((s) => (
                  <tr key={s.email}>
                    <td>{s.email}</td>
                    <td>{s.slack ? <>{s.slack.name ?? "Not on the roster"} <code className="small">{s.slack.userId}</code></> : <span className="muted">None</span>}</td>
                    <td className="small">{s.slack ? HOW[s.slack.source] : ""}</td>
                    <td className="nowrap">
                      <button
                        type="button"
                        className="btn btn-small btn-ghost"
                        disabled={busy}
                        onClick={() => {
                          setEmail(s.email);
                          setUserId(s.slack?.userId ?? "");
                        }}
                      >
                        {s.slack ? "Change" : "Set"}
                      </button>
                      {s.slack && s.slack.source !== "email" && (
                        <button type="button" className="btn btn-small btn-ghost" disabled={busy} onClick={() => put({ email: s.email, userId: null })}>
                          Remove link
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="grid-2 staff-slack-form">
        <div className="field">
          <label htmlFor={emailId}>Google sign-in email</label>
          <input id={emailId} value={email} placeholder="mentor@example.org" autoComplete="off" spellCheck={false} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={userIdId}>Slack member id</label>
          <div className="group-test-row">
            <input
              id={userIdId}
              className="mono"
              value={userId}
              placeholder="U012AB3CD"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setUserId(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && valid && !busy && void put({ email: typedEmail, userId: typedId })}
            />
            <button type="button" className="btn btn-small btn-primary" disabled={!valid || busy} onClick={() => put({ email: typedEmail, userId: typedId })}>
              {busy ? "Saving…" : "Link"}
            </button>
          </div>
          <p className="hint">In Slack: open the person's profile, ⋮, Copy member ID. Saves right away, apart from the Save button at the bottom of the page.</p>
        </div>
      </div>
      <details className="staff-slack-bulk">
        <summary>Link many at once</summary>
        <div className="field">
          <label htmlFor={bulkId}>One person per line: Google sign-in email, then Slack member id</label>
          <textarea id={bulkId} className="mono" rows={6} value={bulk} spellCheck={false} placeholder={"mentor@example.org, U012AB3CD\nother@example.org, U045EF6GH"} onChange={(e) => setBulk(e.target.value)} />
          <p className="hint">Each line is set as an admin link, replacing any link that person had. Lines without both an email and a member id are left in the box.</p>
        </div>
        <button type="button" className="btn btn-small btn-primary" disabled={!bulk.trim() || busy} onClick={linkMany}>
          {busy ? "Linking…" : "Link all"}
        </button>
        {bulkResult && (
          <p className={`alert ${bulkResult.skipped.length ? "alert-warn" : "alert-good"}`} aria-live="polite">
            Linked {bulkResult.linked}.{bulkResult.skipped.length ? ` ${bulkResult.skipped.length} lines couldn't be read and are still in the box.` : ""}
          </p>
        )}
      </details>
      {error && <ErrorBox message={error} />}
    </section>
  );
}
