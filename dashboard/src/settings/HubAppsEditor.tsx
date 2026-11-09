import { APPS_OFF_BY_DEFAULT } from "../../../src/config/schema";
import { Badge } from "../components";
import type { Path } from "./yamlDoc";
import { rawAppEnabled } from "./transportDefaults";

/** Apps that can't be switched off (the hub needs them). */
const ALWAYS_ON = new Set(["attendance"]);

const WARNINGS: Record<string, string> = {
  transport:
    "Switching Windup Transport on starts Slack DMs to students: “How are you getting there?” after they RSVP, sign-up reminders and ride updates for events matched by the transport rules below. Check those rules with “Preview matching events” first.",
};

/** On/off switches for the Windup Dashboard apps (hub.apps). */
export function HubAppsEditor(props: { apps: readonly { id: string; name: string; description: string }[]; raw: any; savedRaw: any; set: (path: Path, value: unknown) => void }) {
  const ids = new Set(props.apps.map((a) => a.id));
  const extra = Object.keys(props.raw?.hub?.apps ?? {}).filter((id) => !ids.has(id));
  const list = [...props.apps, ...extra.map((id) => ({ id, name: id, description: "Not an app this dashboard knows about." }))];
  return (
    <section className="card" id="s-apps" aria-labelledby="hub-apps-h">
      <h3 id="hub-apps-h">Hub apps</h3>
      <p className="muted small">Which apps are on for everyone. An app that's off is hidden from the dashboard and sends no Slack messages.</p>
      <ul className="hub-apps">
        {list.map((a) => {
          const always = ALWAYS_ON.has(a.id);
          const on = always || rawAppEnabled(props.raw, a.id, APPS_OFF_BY_DEFAULT);
          const wasOn = always || rawAppEnabled(props.savedRaw, a.id, APPS_OFF_BY_DEFAULT);
          const inputId = `hub-app-${a.id}`;
          return (
            <li key={a.id} className="hub-app">
              <div className="hub-app-row">
                <span>
                  <label htmlFor={inputId} className="hub-app-name">
                    {a.name}
                  </label>
                  <span className="muted small block">{a.description}</span>
                </span>
                {always ? (
                  <Badge tone="good">Always on</Badge>
                ) : (
                  <span className="switch">
                    <input
                      id={inputId}
                      type="checkbox"
                      role="switch"
                      checked={on}
                      aria-describedby={WARNINGS[a.id] ? `${inputId}-warn` : undefined}
                      onChange={(e) => props.set(["hub", "apps", a.id, "enabled"], e.target.checked)}
                    />
                    <span aria-hidden="true">{on ? "On" : "Off"}</span>
                  </span>
                )}
              </div>
              {WARNINGS[a.id] && (
                <p id={`${inputId}-warn`} className={on && !wasOn ? "alert alert-warn small" : "hint"}>
                  {on && !wasOn ? <strong>Heads up: </strong> : null}
                  {WARNINGS[a.id]}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
