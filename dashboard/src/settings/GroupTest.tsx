/**
 * Settings → Dashboard access → "Test group access": an admin types someone's email and sees, for
 * each saved group, what Google says (member / not a member / group not found / Google's error),
 * plus the role that person would get. Uses the saved settings (POST /api/config/groups/test).
 */
import { useId, useState } from "react";
import type { GroupTestResult } from "../../../src/api/types";
import { api, errorMessage } from "../api";
import { Badge, ErrorBox } from "../components";

const STATUS: Record<GroupTestResult["groups"][number]["status"], { label: string; tone: "good" | "neutral" | "warn" | "bad" }> = {
  member: { label: "Member", tone: "good" },
  not_member: { label: "Not a member", tone: "neutral" },
  group_not_found: { label: "Group not found", tone: "warn" },
  error: { label: "Google error", tone: "bad" },
};

const roleLabel = (r: GroupTestResult["role"]) => (r === "admin" ? "Admin" : r === "mentor" ? "Mentor" : "No access");

export function GroupTest({ unsaved, hasGroups }: { unsaved: boolean; hasGroups: boolean }) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [state, setState] = useState<{ loading: boolean; result: GroupTestResult | null; error: string | null }>({ loading: false, result: null, error: null });
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  const run = async () => {
    setState({ loading: true, result: null, error: null });
    try {
      setState({ loading: false, result: await api<GroupTestResult>("/api/config/groups/test", { method: "POST", body: { email: email.trim() } }), error: null });
    } catch (e) {
      setState({ loading: false, result: null, error: errorMessage(e) });
    }
  };

  const r = state.result;
  return (
    <div className="group-test">
      <div className="field">
        <label htmlFor={id}>Test group access</label>
        <div className="group-test-row">
          <input
            id={id}
            type="email"
            value={email}
            placeholder="someone@team3467.org"
            onChange={(e) => setEmail(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && valid && !state.loading && hasGroups && !unsaved && void run()}
          />
          <button type="button" className="btn btn-small" disabled={!valid || state.loading || !hasGroups || unsaved} onClick={run}>
            {state.loading ? "Asking Google…" : "Test"}
          </button>
        </div>
        <p className="hint">
          {!hasGroups
            ? "Add a group and save to test it."
            : unsaved
              ? "Save your changes first: the test uses the saved settings."
              : "Asks Google now whether this person is in each group above, and shows what role they'd get."}
        </p>
      </div>
      {state.error && <ErrorBox message={state.error} />}
      {r && (
        <div className="group-test-result" aria-live="polite">
          <p>
            <strong>{r.email}</strong> would sign in as <Badge tone={r.role ? "good" : "bad"}>{roleLabel(r.role)}</Badge>
            {r.listed && <span className="muted small"> (on the {r.listed === "admin" ? "Admins" : "Mentors"} list)</span>}
          </p>
          <p className="muted small">Groups read as {r.actAs ?? "nobody (no account set)"}.</p>
          <ul className="group-test-list">
            {r.groups.map((g) => (
              <li key={g.group}>
                <span className="mono">{g.group}</span> <span className="muted small">({g.grants === "admin" ? "admin group" : "mentor group"})</span>{" "}
                <Badge tone={STATUS[g.status].tone}>{STATUS[g.status].label}</Badge>
                {g.hint && <p className="small">{g.hint}</p>}
                {g.error && <p className="small mono muted group-test-error">{g.error}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
