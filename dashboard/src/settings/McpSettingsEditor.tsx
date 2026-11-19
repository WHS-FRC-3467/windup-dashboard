import { useState } from "react";
import { MCP_APP_DEFAULTS } from "../../../src/config/schema";
import { api, errorMessage } from "../api";
import { Badge, ErrorBox, useApi, useMe } from "../components";
import { fmtDateTime } from "../format";
import { Checkbox } from "./fields";
import type { Path } from "./yamlDoc";

interface Connection {
  id: string;
  email: string;
  clientName: string | null;
  createdAt: number;
  expiresAt: number | null;
}
interface ConnectionsResponse {
  connections: Connection[];
  mine: string;
  url: string;
  enabled: boolean;
}

/** Apps whose tools read student data: say so next to their switch. */
const STUDENT_DATA = new Set(["attendance", "transport"]);

/**
 * Settings → General → Claude connector (mcp.*): the switches, how to connect, and who is
 * connected (with Disconnect). See docs/MCP_PLAN.md.
 */
export function McpSettingsEditor(props: { apps: readonly { id: string; name: string }[]; raw: any; set: (path: Path, value: unknown) => void }) {
  const me = useMe();
  const isAdmin = me.role === "admin";
  const m = props.raw?.mcp ?? {};
  const on = !!m.enabled;
  const conns = useApi<ConnectionsResponse>("/api/mcp/connections");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const appSetting = (id: string, key: "enabled" | "write"): boolean => m.apps?.[id]?.[key] ?? MCP_APP_DEFAULTS[id]?.[key] ?? false;

  const disconnect = async (c: Connection) => {
    if (!confirm(`Disconnect ${c.clientName ?? "this app"}${c.email !== conns.data?.mine ? ` for ${c.email}` : ""}? It stops working at once.`)) return;
    setBusy(c.id);
    setErr(null);
    try {
      await api(`/api/mcp/connections/${encodeURIComponent(c.email)}/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      conns.reload();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const url = conns.data?.url ?? `${location.origin}/mcp`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked: the address is on screen */
    }
  };

  return (
    <section className="card" id="s-mcp" aria-labelledby="mcp-h">
      <h3 id="mcp-h">Claude connector</h3>
      <p className="muted small">
        Lets mentors use Windup Dashboard from Claude (claude.ai, Claude Desktop, mobile, Claude Code). Each person connects with their Google sign-in and gets their own dashboard role. No tool sends
        Slack messages.
      </p>
      <Checkbox label="Turn on the Claude connector" checked={on} onChange={(v) => props.set(["mcp", "enabled"], v)} hint="While off, the connector's address answers “not found”." />

      <h4>Apps</h4>
      <ul className="hub-apps">
        {props.apps.map((a) => {
          const enabled = appSetting(a.id, "enabled");
          const write = appSetting(a.id, "write");
          return (
            <li key={a.id} className="hub-app">
              <div className="hub-app-row">
                <span>
                  <span className="hub-app-name">{a.name}</span>
                  {STUDENT_DATA.has(a.id) && <span className="muted small block">Reads student data. Check your school's and team's rules on sharing it with AI tools first.</span>}
                </span>
                <span className="switch">
                  <input id={`mcp-app-${a.id}`} type="checkbox" role="switch" checked={enabled} aria-label={`${a.name} tools`} onChange={(e) => props.set(["mcp", "apps", a.id, "enabled"], e.target.checked)} />
                  <span aria-hidden="true">{enabled ? "On" : "Off"}</span>
                </span>
              </div>
              {enabled && a.id === "purchases" && (
                <Checkbox
                  label="Admins may add data (record orders, place carts, add tracking and invoices)"
                  checked={write}
                  onChange={(v) => props.set(["mcp", "apps", a.id, "write"], v)}
                  hint="Orders added through Claude wait under “Needs review” on the Purchases Tracking page."
                />
              )}
            </li>
          );
        })}
      </ul>

      <h4>Connecting</h4>
      <div className="field">
        <span className="muted small">Connector address</span>
        <div className="row gap">
          <code className="mono">{url}</code>
          <button type="button" className="btn btn-small" onClick={copy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <ol className="small">
        <li>Once, a Claude organization owner adds it: claude.ai admin settings → Connectors → Add custom connector, named “Windup Dashboard”, with the address above.</li>
        <li>Each mentor: claude.ai → Settings → Connectors → Windup Dashboard → Connect, then sign in with Google and choose Allow.</li>
        <li>For importing orders from email, also connect Gmail with the mailbox that gets vendor emails.</li>
      </ol>

      <h4>{isAdmin ? "Connections" : "Your connections"}</h4>
      {err && <ErrorBox message={err} />}
      {conns.error ? (
        <ErrorBox message={conns.error} onRetry={conns.reload} />
      ) : !conns.data ? (
        <p className="muted small">Loading…</p>
      ) : conns.data.connections.length === 0 ? (
        <p className="muted small">Nobody{isAdmin ? "" : " (you)"} has connected yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              {isAdmin && <th scope="col">Person</th>}
              <th scope="col">App</th>
              <th scope="col">Connected</th>
              <th scope="col">Expires if unused</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {conns.data.connections.map((c) => (
              <tr key={c.id}>
                {isAdmin && (
                  <td>
                    {c.email}
                    {c.email === conns.data!.mine && (
                      <>
                        {" "}
                        <Badge>you</Badge>
                      </>
                    )}
                  </td>
                )}
                <td>{c.clientName ?? "Unnamed app"}</td>
                <td>{fmtDateTime(c.createdAt)}</td>
                <td>{c.expiresAt ? fmtDateTime(c.expiresAt * (c.expiresAt < 1e12 ? 1000 : 1)) : "—"}</td>
                <td>
                  <button type="button" className="btn btn-small" disabled={busy === c.id} onClick={() => disconnect(c)}>
                    Disconnect
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
