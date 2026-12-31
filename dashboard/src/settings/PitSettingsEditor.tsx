import { Link } from "react-router";
import { Checkbox, IdPicker, MultiIdPicker, type PickOption } from "./fields";
import type { NavNode } from "./SettingsNav";
import type { Path } from "./yamlDoc";

export interface PitSettingsProps {
  p: any;
  /** The Pit app's hub switch is off (settings still save, nothing runs). */
  appOff: boolean;
  set: (path: Path, value: unknown) => void;
  channels: PickOption[];
  usergroups: PickOption[];
}

export function pitNavNodes(): NavNode[] {
  return [
    { id: "s-pit-calls", label: "Call to pit" },
    { id: "s-pit-people", label: "Pit crew" },
  ];
}

/** Editor for the `pit:` block (Windup Pit). Shifts, the checklist and the pit computer are in the app. */
export function PitSettingsEditor({ p, appOff, set, channels, usergroups }: PitSettingsProps) {
  const path = (...rest: Path): Path => ["pit", ...rest];
  return (
    <>
      <h2 className="settings-group" id="s-pit">
        Windup Pit
      </h2>
      {appOff && <p className="muted small">Pit is switched off in Hub apps (under General). You can set it up here first; nothing runs until it's switched on.</p>}
      <p className="muted small">
        Shifts, the checklist and the pit computer's key are in the app, under <Link to="/pit/setup">Windup Pit</Link>.
      </p>

      <section className="card" id="s-pit-calls">
        <h3>Call to pit</h3>
        <Checkbox
          label="Send Slack messages from Pit"
          checked={!!p?.send_messages}
          onChange={(v) => set(path("send_messages"), v)}
          hint="On: someone at the pit TV can pick a name, and the bot posts in this channel and mentions that person. Off: Pit never sends anything. Try it with a private test channel first."
        />
        <IdPicker label="Channel" value={p?.channel} options={channels} onChange={(v) => set(path("channel"), v || undefined)} placeholder="C0123ABCD" hint="The bot has to be a member of the channel." />
        {p?.send_messages && !p?.channel && <p className="error-text">Pick a channel, or calls stay off.</p>}
      </section>

      <section className="card" id="s-pit-people">
        <h3>Pit crew</h3>
        <MultiIdPicker
          label="Slack user groups"
          value={p?.usergroups}
          options={usergroups}
          onChange={(v) => set(path("usergroups"), v)}
          hint="Members can be put on shifts and be called. Leave it empty to use the default roster groups. Their first name and last initial show on the pit TV."
        />
      </section>
    </>
  );
}
