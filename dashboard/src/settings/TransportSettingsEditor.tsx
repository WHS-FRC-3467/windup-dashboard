import { useState } from "react";
import type { Document } from "yaml";
import type { PreviewResult, RulePreviewItem, TransportMode } from "../../../src/apps/transport/types";
import { MODE_LABELS } from "../../../src/apps/transport/types";
import { api, ApiError, errorMessage } from "../api";
import { Badge, ErrorBox } from "../components";
import { fmtDate, fmtDateTime } from "../format";
import { Checkbox, ListInput, NumberInput, Select, TextInput } from "./fields";
import { appendItem, moveItem, removeItem, type Path } from "./yamlDoc";
import type { NavNode } from "./SettingsNav";
import { DAILY_SHUTTLE_DEFAULTS, dailyShuttleOf, newBusTemplate, newPickupLocation, newTransportRule, toggleIn, validTimeOfDay } from "./transportDefaults";

const DUR_HINT = 'e.g. "90m", "2d"';
const ALL_MODES = Object.keys(MODE_LABELS) as TransportMode[];
const DEFAULT_MODES: TransportMode[] = ["team_bus", "carpool", "drive_self", "student_driver", "parent_dropoff"];

const reminderList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((r) => (r && typeof r === "object" ? String((r as any).before ?? "") : String(r))).filter(Boolean) : [];
const toReminders = (list: string[]) => list.map((before) => ({ before }));
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export interface TransportSettingsProps {
  t: any;
  /** The transport app's hub switch is off (settings still save, nothing runs). */
  appOff: boolean;
  set: (path: Path, value: unknown) => void;
  edit: (fn: (doc: Document) => void) => void;
  /** The editor's current (maybe unsaved) YAML; lets "Preview matching events" test unsaved rules. */
  yaml?: string;
}

/** Section nav entries for the transport settings (ids match the sections below). */
export function transportNavNodes(t: any): NavNode[] {
  return [
    { id: "s-tr-messages", label: "Slack messages" },
    { id: "s-tr-general", label: "General" },
    { id: "s-tr-locations", label: "Pickup locations" },
    { id: "s-tr-buses", label: "Bus templates" },
    {
      id: "s-tr-rules",
      label: "Which events need transport",
      children: arr(t?.rules).map((r, i) => ({ id: `s-tr-rule-${i}`, label: String(r?.id ?? `Rule ${i + 1}`) })),
    },
    { id: "s-tr-preview", label: "Preview matching events" },
  ];
}

/** Editor for the `transport:` block (Windup Transport). */
export function TransportSettingsEditor({ t, appOff, set, edit, yaml }: TransportSettingsProps) {
  const p = (...rest: Path): Path => ["transport", ...rest];
  const locations = arr(t?.pickup_locations);
  const templates = arr(t?.bus_templates);
  const rules = arr(t?.rules);
  const locOptions = locations.map((l) => ({ value: String(l?.id ?? ""), label: l?.name ? `${l.name} (${l.id})` : String(l?.id ?? "") }));

  return (
    <>
      <h2 className="settings-group" id="s-transport">
        Windup Transport
      </h2>
      {appOff && <p className="muted small">Transport is switched off in Hub apps (under General). You can set it up here first; nothing runs until it's switched on.</p>}

      <section className="card" id="s-tr-messages">
        <h3>Slack messages</h3>
        <Checkbox
          label="Send Slack messages from Transport"
          checked={!!t?.send_messages}
          onChange={(v) => set(p("send_messages"), v)}
          hint="Off while you test: Transport works on the dashboard (sign-ups, buses, parent links) but never DMs or posts to anyone. Turn on to send sign-up announcements, reminders, ride summaries and change notices."
        />
        {t?.send_messages && !appOff && (
          <p className="alert alert-warn">Messages are on: students on the roster will be DMed about every upcoming event that needs transport.</p>
        )}
      </section>

      <section className="card" id="s-tr-general">
        <h3>General</h3>
        <div className="grid-2">
          <ListInput
            label="Transport coordinators"
            lines
            value={t?.coordinators}
            onChange={(v) => set(p("coordinators"), v)}
            hint="Google emails, one per line. They can manage buses, cars and sign-ups without being admins. They also need to be on the dashboard access list. Kept privately, like the access list (not saved to GitHub)."
          />
          <div>
            <TextInput label="Look this far ahead in the calendar" mono value={t?.lookahead} onChange={(v) => set(p("lookahead"), v)} placeholder="60d" hint={DUR_HINT} />
            <Checkbox
              label="Show student drivers' phone numbers on the parent page"
              checked={!!t?.parent_view?.show_student_driver_phone}
              onChange={(v) => set(p("parent_view", "show_student_driver_phone"), v)}
              hint="Adult drivers' and chaperones' phones are always shown to parents."
            />
            <TextInput
              label="Parent links stop working this long after the event"
              mono
              value={t?.parent_view?.expires_after}
              onChange={(v) => set(p("parent_view", "expires_after"), v)}
              placeholder="3d"
              hint={DUR_HINT}
            />
          </div>
        </div>
      </section>

      <section className="card" id="s-tr-locations">
        <h3>Pickup locations</h3>
        <p className="muted small">Places buses and carpools leave from. Bus templates point at one of these.</p>
        {locations.length === 0 && <p className="muted small">No pickup locations yet.</p>}
        {locations.map((l, i) => (
          <fieldset key={i} className="tr-set-row">
            <legend>{l?.name || l?.id || `Location ${i + 1}`}</legend>
            <div className="grid-3">
              <TextInput label="Id" mono value={l?.id} onChange={(v) => set(p("pickup_locations", i, "id"), v)} hint="Bus templates refer to this id." />
              <TextInput label="Name" value={l?.name} onChange={(v) => set(p("pickup_locations", i, "name"), v)} placeholder="Windham High School, back lot" />
              <TextInput label="Map link (optional)" value={l?.map_url} onChange={(v) => set(p("pickup_locations", i, "map_url"), v)} placeholder="https://maps.google.com/…" />
            </div>
            <button
              type="button"
              className="btn btn-small btn-ghost danger"
              onClick={() => confirm(`Remove the pickup location "${l?.name ?? l?.id}"?`) && edit((doc) => removeItem(doc, p("pickup_locations"), i))}
            >
              Remove
            </button>
          </fieldset>
        ))}
        <button type="button" className="btn btn-small" onClick={() => edit((doc) => appendItem(doc, p("pickup_locations"), newPickupLocation(locations)))}>
          + Add pickup location
        </button>
      </section>

      <section className="card" id="s-tr-buses">
        <h3>Bus templates</h3>
        <p className="muted small">Buses created automatically for each event a rule catches. Mentors can still add or change buses per event.</p>
        {templates.length === 0 && <p className="muted small">No bus templates yet.</p>}
        {templates.map((b, i) => {
          const title = b?.label ? `${b.label} (${b.id})` : b?.id ?? `Template ${i + 1}`;
          return (
            <details key={i} className="card type-card" open={templates.length <= 2}>
              <summary>
                <span className="type-title">{title}</span>
                <span className="row-actions" onClick={(e) => e.preventDefault()}>
                  <button
                    type="button"
                    className="btn btn-small btn-ghost danger"
                    onClick={() => confirm(`Remove the bus template "${title}"? Rules that use it must be updated too.`) && edit((doc) => removeItem(doc, p("bus_templates"), i))}
                    aria-label={`Remove ${title}`}
                  >
                    Remove
                  </button>
                </span>
              </summary>
              <div className="grid-3">
                <TextInput label="Id" mono value={b?.id} onChange={(v) => set(p("bus_templates", i, "id"), v)} hint="Rules refer to this id." />
                <TextInput label="Label" value={b?.label} onChange={(v) => set(p("bus_templates", i, "label"), v)} placeholder="Team bus" />
                <NumberInput label="Seats for students" value={b?.capacity} onChange={(v) => set(p("bus_templates", i, "capacity"), v)} min={1} max={200} step={1} placeholder="30" />
                <Select label="Pickup location" value={b?.depart?.location} options={locOptions} onChange={(v) => set(p("bus_templates", i, "depart", "location"), v)} />
                <TextInput
                  label="Leaves this long before the event starts"
                  mono
                  value={b?.depart?.before_start}
                  onChange={(v) => set(p("bus_templates", i, "depart", "before_start"), v)}
                  placeholder="90m"
                  hint={DUR_HINT}
                />
                <TextInput
                  label="Leaves the venue this long after the event ends"
                  mono
                  value={b?.return?.after_end}
                  onChange={(v) => set(p("bus_templates", i, "return", "after_end"), v)}
                  placeholder="0m"
                  hint={DUR_HINT}
                />
                <TextInput
                  label="All-day events: leaves at (first day)"
                  mono
                  value={b?.depart?.all_day_at}
                  onChange={(v) => set(p("bus_templates", i, "depart", "all_day_at"), v)}
                  placeholder="06:00"
                  hint="24-hour time. Competitions are all-day events, so this is when the bus leaves for them."
                />
                <TextInput
                  label="All-day events: leaves the venue at (last day)"
                  mono
                  value={b?.return?.all_day_at}
                  onChange={(v) => set(p("bus_templates", i, "return", "all_day_at"), v)}
                  placeholder="18:00"
                  hint="24-hour time."
                />
                <NumberInput
                  label="Chaperones needed (min)"
                  value={b?.chaperones?.min}
                  onChange={(v) => set(p("bus_templates", i, "chaperones", "min"), v)}
                  min={0}
                  step={1}
                  placeholder="1"
                  hint="Buses with fewer are flagged."
                />
                <NumberInput label="Chaperones allowed (max)" value={b?.chaperones?.max} onChange={(v) => set(p("bus_templates", i, "chaperones", "max"), v)} min={1} step={1} placeholder="1" />
              </div>
            </details>
          );
        })}
        <button
          type="button"
          className="btn btn-small"
          onClick={() => edit((doc) => appendItem(doc, p("bus_templates"), newBusTemplate(templates, locations[0]?.id)))}
          disabled={locations.length === 0}
          title={locations.length === 0 ? "Add a pickup location first" : undefined}
        >
          + Add bus template
        </button>
      </section>

      <section className="card" id="s-tr-rules">
        <h3>Which events need transport</h3>
        <p className="muted small">
          Keyword rules, checked against every calendar event. The first rule that matches wins. Broad words like "event" can catch more than you mean: use “Preview matching events” and add
          exclusions.
        </p>
        {rules.length === 0 && <p className="muted small">No rules yet, so no events need transport.</p>}
        {rules.map((r, i) => (
          <RuleEditor
            key={i}
            anchorId={`s-tr-rule-${i}`}
            r={r}
            index={i}
            count={rules.length}
            templates={templates}
            set={set}
            move={(to) => edit((doc) => moveItem(doc, p("rules"), i, to))}
            remove={() => edit((doc) => removeItem(doc, p("rules"), i))}
          />
        ))}
        <button type="button" className="btn btn-small" onClick={() => edit((doc) => appendItem(doc, p("rules"), newTransportRule(rules)))}>
          + Add rule
        </button>
      </section>

      <TransportPreview yaml={yaml} />
    </>
  );
}

function RuleEditor(props: { anchorId?: string; r: any; index: number; count: number; templates: any[]; set: (path: Path, value: unknown) => void; move: (to: number) => void; remove: () => void }) {
  const { r, index, count, templates, set } = props;
  const p = (...rest: Path): Path => ["transport", "rules", index, ...rest];
  const title = r?.id ?? `Rule ${index + 1}`;
  const modes: TransportMode[] = Array.isArray(r?.modes) ? r.modes : DEFAULT_MODES;
  const buses: string[] = arr(r?.buses);
  const approval = r?.approval ?? {};
  return (
    <details className="card type-card" id={props.anchorId} open={count <= 2}>
      <summary>
        <span className="type-title">
          <span className="muted small">#{index + 1}</span> {title}
        </span>
        <span className="row-actions" onClick={(e) => e.preventDefault()}>
          <button type="button" className="btn btn-small btn-ghost" disabled={index === 0} onClick={() => props.move(index - 1)} aria-label={`Move ${title} up`}>
            ↑
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={index === count - 1} onClick={() => props.move(index + 1)} aria-label={`Move ${title} down`}>
            ↓
          </button>
          <button type="button" className="btn btn-small btn-ghost danger" onClick={() => confirm(`Remove the transport rule "${title}"?`) && props.remove()} aria-label={`Remove ${title}`}>
            Remove
          </button>
        </span>
      </summary>

      <TextInput label="Id" mono value={r?.id} onChange={(v) => set(p("id"), v)} hint="lowercase letters, digits, - and _" />

      <fieldset>
        <legend>Which calendar events match</legend>
        <div className="grid-3">
          <ListInput label="Title contains any of" value={r?.match?.title_contains} onChange={(v) => set(p("match", "title_contains"), v)} placeholder="competition, event" />
          <ListInput label="…but not if the title contains" value={r?.match?.title_excludes} onChange={(v) => set(p("match", "title_excludes"), v)} placeholder="outreach event" />
          <ListInput label="Description contains any of" value={r?.match?.description_contains} onChange={(v) => set(p("match", "description_contains"), v)} placeholder="#bus" />
        </div>
      </fieldset>

      <fieldset>
        <legend>Ways students can travel</legend>
        <div className="tr-checks">
          {ALL_MODES.map((m) => (
            <Checkbox
              key={m}
              label={MODE_LABELS[m]}
              checked={modes.includes(m)}
              onChange={(on) => {
                const next = toggleIn(modes, m, on, ALL_MODES);
                if (next.length) set(p("modes"), next);
              }}
            />
          ))}
        </div>
        <p className="hint">Admins can change this per event on the transport board.</p>
      </fieldset>

      <fieldset>
        <legend>Buses created automatically</legend>
        {templates.length === 0 ? (
          <p className="muted small">Add a bus template above to create buses automatically.</p>
        ) : (
          <div className="tr-checks">
            {templates.map((b) => (
              <Checkbox key={String(b?.id)} label={b?.label ? `${b.label} (${b.id})` : String(b?.id)} checked={buses.includes(b?.id)} onChange={(on) => set(p("buses"), toggleIn(buses, String(b?.id), on))} />
            ))}
          </div>
        )}
        {buses
          .filter((id) => !templates.some((b) => b?.id === id))
          .map((id) => (
            <p key={id} className="error-text small">
              Unknown bus template "{id}".{" "}
              <button type="button" className="btn-link small" onClick={() => set(p("buses"), buses.filter((x) => x !== id))}>
                Remove it
              </button>
            </p>
          ))}
      </fieldset>

      <fieldset>
        <legend>Deadline, reminders and slips</legend>
        <div className="grid-2">
          <TextInput label="Sign-ups close this long before the event" mono value={r?.deadline_before} onChange={(v) => set(p("deadline_before"), v)} placeholder="2d" hint={DUR_HINT} />
          <ListInput
            label="Remind students who haven't answered, this long before"
            value={reminderList(r?.reminders)}
            onChange={(v) => set(p("reminders"), toReminders(v))}
            placeholder="3d, 1d"
            hint={DUR_HINT}
          />
        </div>
        <Checkbox
          label="Show permission-slip status and flag riders without a verified slip"
          checked={r?.require_slip !== false}
          onChange={(v) => set(p("require_slip"), v)}
        />
      </fieldset>

      <DailyShuttleFields r={r} set={(rest, v) => set(p("daily_shuttle", ...rest), v)} />

      <fieldset>
        <legend>Needs a mentor's approval</legend>
        <Checkbox label="Students driving themselves" checked={approval.drive_self !== false} onChange={(v) => set(p("approval", "drive_self"), v)} />
        <Checkbox label="Student drivers taking others" checked={approval.student_driver !== false} onChange={(v) => set(p("approval", "student_driver"), v)} />
        <Checkbox label="Parent carpools offered by students" checked={approval.carpool !== false} onChange={(v) => set(p("approval", "carpool"), v)} />
      </fieldset>
    </details>
  );
}

function DailyShuttleFields({ r, set }: { r: any; set: (rest: Path, value: unknown) => void }) {
  const d = dailyShuttleOf(r);
  const raw = r?.daily_shuttle ?? {};
  const badTime = (v: unknown) => (validTimeOfDay(v) ? undefined : <span className="error-text">Use 24-hour "HH:MM", e.g. 07:30.</span>);
  return (
    <fieldset>
      <legend>Daily shuttles</legend>
      <Checkbox
        label="Daily shuttles for multi-day events"
        checked={d.enabled}
        onChange={(v) => set(["enabled"], v)}
        hint="For overnight competitions: one shuttle per day from the hotel to the venue and back. Students sign up day by day on My rides; chaperones take roll call."
      />
      {d.enabled && (
        <div className="grid-3">
          <TextInput label="Label" value={raw.label} onChange={(v) => set(["label"], v)} placeholder={DAILY_SHUTTLE_DEFAULTS.label} />
          <NumberInput label="Seats" value={raw.capacity} onChange={(v) => set(["capacity"], v)} min={1} max={200} step={1} placeholder={String(DAILY_SHUTTLE_DEFAULTS.capacity)} />
          <TextInput label="Leaves from" value={raw.from} onChange={(v) => set(["from"], v)} placeholder={DAILY_SHUTTLE_DEFAULTS.from} hint="e.g. Team hotel" />
          <TextInput
            label="Leaves for the venue at"
            mono
            value={raw.depart_at}
            onChange={(v) => set(["depart_at"], v)}
            placeholder={DAILY_SHUTTLE_DEFAULTS.depart_at}
            hint={badTime(raw.depart_at) ?? "24-hour time, each day."}
          />
          <TextInput
            label="Leaves the venue at"
            mono
            value={raw.return_at}
            onChange={(v) => set(["return_at"], v)}
            placeholder={DAILY_SHUTTLE_DEFAULTS.return_at}
            hint={badTime(raw.return_at) ?? "24-hour time, each day."}
          />
        </div>
      )}
    </fieldset>
  );
}

type PreviewState = { loading: boolean; items: RulePreviewItem[] | null; errors: string[]; error: string | null; unsaved: boolean };

function TransportPreview({ yaml }: { yaml?: string }) {
  const [state, setState] = useState<PreviewState>({ loading: false, items: null, errors: [], error: null, unsaved: false });
  const run = async () => {
    setState({ loading: true, items: null, errors: [], error: null, unsaved: false });
    if (yaml) {
      try {
        const r = await api<PreviewResult>("/api/transport/preview", { method: "POST", body: { yaml } });
        setState({ loading: false, items: r.items ?? [], errors: r.errors ?? [], error: null, unsaved: true });
        return;
      } catch (e) {
        // A config error comes back as 400 with errors[]; show those. Anything else: fall back to the saved settings.
        if (e instanceof ApiError && Array.isArray(e.body.errors) && e.body.errors.length) {
          setState({ loading: false, items: null, errors: (e.body.errors as unknown[]).map(String), error: null, unsaved: true });
          return;
        }
      }
    }
    try {
      const r = await api<PreviewResult>("/api/transport/preview");
      setState({ loading: false, items: r.items, errors: r.errors ?? [], error: null, unsaved: false });
    } catch (e) {
      setState({ loading: false, items: null, errors: [], error: errorMessage(e), unsaved: false });
    }
  };
  return (
    <section className="card" id="s-tr-preview">
      <div className="page-header">
        <h3>Preview matching events</h3>
        <button type="button" className="btn btn-small" disabled={state.loading} onClick={run}>
          {state.loading ? "Checking calendar…" : "Run preview"}
        </button>
      </div>
      <p className="muted small">
        Which upcoming calendar events each transport rule catches,{" "}
        {yaml ? "using the settings on this page, including changes you haven't saved yet." : "using the saved settings. Save first to preview changes."}
      </p>
      {state.error && <ErrorBox message={state.error} />}
      {state.errors.length > 0 && (
        <div className="alert alert-error" role="alert">
          <span>
            The settings have problems, so the preview can't run:
            <ul className="tr-plain">
              {state.errors.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          </span>
        </div>
      )}
      {state.items && !state.unsaved && yaml && <p className="hint">Showing the saved settings (the server couldn't preview unsaved changes).</p>}
      {state.items &&
        (state.items.length === 0 ? (
          <div className="empty">No upcoming calendar events.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Start</th>
                  <th scope="col">Calendar event</th>
                  <th scope="col">Rule</th>
                  <th scope="col">Tracked</th>
                </tr>
              </thead>
              <tbody>
                {state.items.map((i, n) => (
                  <tr key={`${i.title}-${i.startAt}-${n}`} className={i.ruleId ? undefined : "row-muted"}>
                    <td className="nowrap">{i.allDay ? fmtDate(i.startAt) : fmtDateTime(i.startAt)}</td>
                    <td>{i.title}</td>
                    <td>{i.ruleId ? <code>{i.ruleId}</code> : <span className="muted">no match</span>}</td>
                    <td>{i.tracked ? <Badge tone="good">Tracked</Badge> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </section>
  );
}
