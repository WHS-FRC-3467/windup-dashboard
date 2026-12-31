import { useEffect, useMemo, useState } from "react";
import { APPS_OFF_BY_DEFAULT, parseConfigYaml } from "../../../src/config/schema";
import type { ConfigResponse, ConfigSaveResponse, PreviewItemDto, SlackMeta } from "../../../src/api/types";
import { api, ApiError, errorMessage } from "../api";
import { Badge, ErrorBox, Loading, PageHeader, useApi, useMe } from "../components";
import { fmtDateTime } from "../format";
import { appendItem, editYaml, moveItem, readRaw, removeItem, setPath, type Path } from "../settings/yamlDoc";
import { Checkbox, ListInput, MultiIdPicker, NumberInput, TextInput, type PickOption } from "../settings/fields";
import { EventTypeEditor } from "../settings/EventTypeEditor";
import { HubAppsEditor } from "../settings/HubAppsEditor";
import { McpSettingsEditor } from "../settings/McpSettingsEditor";
import { GroupTest } from "../settings/GroupTest";
import { TestDm } from "../settings/TestDm";
import { StaffSlack } from "../settings/StaffSlack";
import { RosterReviewSettings } from "../settings/RosterReviewSettings";
import { SettingsNav, type NavNode } from "../settings/SettingsNav";
import { TransportSettingsEditor, transportNavNodes } from "../settings/TransportSettingsEditor";
import { PurchasesSettingsEditor, purchasesNavNodes } from "../settings/PurchasesSettingsEditor";
import { CamSettingsEditor, camNavNodes } from "../settings/CamSettingsEditor";
import { PitSettingsEditor, pitNavNodes } from "../settings/PitSettingsEditor";
import { rawAppEnabled } from "../settings/transportDefaults";
import { APPS } from "../apps/index";

type Tab = "form" | "yaml";
type SaveState = { kind: "idle" } | { kind: "saving" } | { kind: "done"; res: ConfigSaveResponse } | { kind: "error"; message: string; conflict?: boolean };

export function SettingsPage() {
  const me = useMe();
  const cfg = useApi<ConfigResponse>("/api/config");
  const meta = useApi<SlackMeta>("/api/slack/meta");
  const [yaml, setYaml] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("form");
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [editError, setEditError] = useState<string | null>(null);

  // Initialise the editor from the server copy (and after a reload).
  useEffect(() => {
    if (cfg.data) setYaml(cfg.data.yaml);
  }, [cfg.data]);

  const dirty = yaml !== null && cfg.data !== null && yaml !== cfg.data.yaml;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const validation = useMemo(() => (yaml === null ? null : parseConfigYaml(yaml)), [yaml]);
  const raw = useMemo(() => (yaml === null ? null : readRaw(yaml)), [yaml]);
  const savedRaw = useMemo(() => (cfg.data ? readRaw(cfg.data.yaml).raw : null), [cfg.data]);

  const channels: PickOption[] = useMemo(() => (meta.data?.channels ?? []).map((c) => ({ id: c.id, label: `#${c.name}${c.isPrivate ? " 🔒" : ""}` })), [meta.data]);
  const usergroups: PickOption[] = useMemo(() => (meta.data?.usergroups ?? []).map((g) => ({ id: g.id, label: `@${g.handle}${g.name && g.name !== g.handle ? ` (${g.name})` : ""}` })), [meta.data]);

  if (cfg.loading && !cfg.data) return <Loading />;
  if (cfg.error && !cfg.data) return <ErrorBox message={cfg.error} onRetry={cfg.reload} />;
  if (!cfg.data || yaml === null || !raw || !validation) return null;
  const base = cfg.data;

  const edit = (fn: Parameters<typeof editYaml>[1]) => {
    try {
      setYaml(editYaml(yaml, fn));
      setEditError(null);
      if (save.kind === "done" || save.kind === "error") setSave({ kind: "idle" });
    } catch (e) {
      setEditError(errorMessage(e));
    }
  };
  const set = (path: Path, value: unknown) => edit((doc) => setPath(doc, path, value));

  const doSave = async () => {
    setSave({ kind: "saving" });
    try {
      const res = await api<ConfigSaveResponse>("/api/config", { method: "POST", body: { yaml, baseVersion: base.version } });
      setSave({ kind: "done", res });
      cfg.reload();
    } catch (e) {
      const errs = e instanceof ApiError && Array.isArray(e.body.errors) ? `: ${(e.body.errors as string[]).join("; ")}` : "";
      setSave({ kind: "error", message: errorMessage(e) + errs, conflict: e instanceof ApiError && e.status === 409 });
    }
  };

  const discard = () => {
    if (dirty && !confirm("Discard your unsaved changes?")) return;
    setYaml(base.yaml);
    setSave({ kind: "idle" });
  };

  const r = raw.raw ?? {};
  const types: any[] = Array.isArray(r.event_types) ? r.event_types : [];
  const calendars: string[] = Array.isArray(r.calendars) ? r.calendars : [];
  const transportOff = !rawAppEnabled(r, "transport", APPS_OFF_BY_DEFAULT);
  const purchasesOff = !rawAppEnabled(r, "purchases", APPS_OFF_BY_DEFAULT);
  const camOff = !rawAppEnabled(r, "cam", APPS_OFF_BY_DEFAULT);
  const pitOff = !rawAppEnabled(r, "pit", APPS_OFF_BY_DEFAULT);
  const navTree: NavNode[] = [
    {
      id: "s-general",
      label: "General",
      children: [
        { id: "s-basics", label: "Calendar and time zone" },
        { id: "s-access", label: "Dashboard access" },
        { id: "s-staff-slack", label: "Staff Slack accounts" },
        { id: "s-roster", label: "Roster" },
        { id: "s-apps", label: "Hub apps" },
        { id: "s-mcp", label: "Claude connector", note: r.mcp?.enabled ? undefined : "off" },
        { id: "s-test-dm", label: "Slack test messages" },
      ],
    },
    {
      id: "s-attendance",
      label: "Windup Attendance",
      children: [
        { id: "s-checkin", label: "Check-in" },
        { id: "s-slips", label: "Permission slips" },
        { id: "s-calendar-edits", label: "Google Calendar edits" },
        { id: "s-roster-review", label: "Roster review and letters" },
        { id: "s-event-types", label: "Event types", children: types.map((t, i) => ({ id: `s-type-${i}`, label: String(t?.name || t?.id || `Type ${i + 1}`) })) },
        { id: "s-attendance-preview", label: "Preview matching events" },
      ],
    },
    { id: "s-transport", label: "Windup Transport", note: transportOff ? "off" : undefined, children: transportNavNodes(r.transport) },
    { id: "s-purchases", label: "Windup Purchases", note: purchasesOff ? "off" : undefined, children: purchasesNavNodes() },
    { id: "s-cam", label: "Windup CAM", note: camOff ? "off" : undefined, children: camNavNodes() },
    { id: "s-pit", label: "Windup Pit", note: pitOff ? "off" : undefined, children: pitNavNodes() },
    { id: "s-save", label: "Save" },
    { id: "s-history", label: "History" },
  ];

  return (
    <>
      <PageHeader title="Settings">
        <span className="muted small">
          Version {base.version} · {base.updatedBy ?? "—"} · {fmtDateTime(base.updatedAt)}
        </span>
      </PageHeader>

      <div className="tabs" role="tablist" aria-label="Editor">
        <button type="button" role="tab" aria-selected={tab === "form"} onClick={() => setTab("form")}>
          Form
        </button>
        <button type="button" role="tab" aria-selected={tab === "yaml"} onClick={() => setTab("yaml")}>
          YAML
        </button>
      </div>

      {meta.data?.warning && <div className="alert alert-warn">{meta.data.warning} You can still type ids by hand.</div>}
      {editError && <ErrorBox message={editError} />}

      {tab === "yaml" ? (
        <div className="card">
          <label htmlFor="yaml-editor" className="sr-only">
            Configuration YAML
          </label>
          <textarea id="yaml-editor" className="yaml-editor mono" spellCheck={false} value={yaml} onChange={(e) => setYaml(e.target.value)} rows={30} />
          <p className="hint">Comments are kept. Durations: "30m", "24h", "21d". Times are 24-hour "HH:MM" in the configured timezone.</p>
        </div>
      ) : raw.error ? (
        <div className="alert alert-error" role="alert">
          The YAML has a syntax error, so the form can't show it. Fix it in the YAML tab: {raw.error}
        </div>
      ) : (
        <div className="settings-layout">
          <SettingsNav tree={navTree} />
          <div className="settings-form">
          <h2 className="settings-group" id="s-general">
            General
          </h2>
          <section className="card" id="s-basics">
            <h3>Calendar and time zone</h3>
            <div className="grid-2">
              <TextInput label="Timezone" value={r.timezone} onChange={(v) => set(["timezone"], v)} placeholder="America/New_York" hint="IANA name, e.g. America/New_York" />
              <ListInput label="Google Calendar ids" lines value={calendars} onChange={(v) => set(["calendars"], v)} hint="One per line. Every app reads events from these calendars." />
            </div>
          </section>

          <section className="card" id="s-access">
            <h3>Dashboard access</h3>
            <p className="muted small">These emails and group addresses are kept privately in the dashboard's database. They are never written to the copy of the settings saved on GitHub.</p>
            <div className="grid-2">
              <ListInput label="Admins (change settings, approve and order parts, cancel events, slips)" lines value={r.access?.admins} onChange={(v) => set(["access", "admins"], v)} hint="Google account emails, one per line." />
              <ListInput
                label="Mentors (see everything, request parts, add tracking, check people in)"
                lines
                value={r.access?.viewers}
                onChange={(v) => set(["access", "viewers"], v)}
                hint="Can't change settings, approve or order parts, or cancel events."
              />
            </div>
            <h4>Google Groups</h4>
            <p className="muted small">
              Everyone in these Google Workspace groups gets that role, with no need to list them one by one. Membership is checked with Google and remembered for 15
              minutes, so someone removed from a group loses access within 15 minutes. Needs domain-wide delegation of the group-member read
              scope (see docs/SETUP.md).
            </p>
            <div className="grid-2">
              <ListInput label="Admin groups" lines value={r.access?.admin_groups} onChange={(v) => set(["access", "admin_groups"], v)} placeholder="admins@team3467.org" hint="Group emails, one per line." />
              <ListInput label="Mentor groups" lines value={r.access?.mentor_groups} onChange={(v) => set(["access", "mentor_groups"], v)} placeholder="mentors@team3467.org" />
            </div>
            <TextInput
              label="Read groups as"
              value={r.access?.groups_act_as}
              onChange={(v) => set(["access", "groups_act_as"], v || undefined)}
              placeholder={r.calendar_edits?.act_as ?? "admin@team3467.org"}
              hint="A Workspace admin who can see group members. Leave empty to use the “Edit the calendar as” account below."
            />
            <GroupTest
              hasGroups={(savedRaw?.access?.admin_groups ?? []).length + (savedRaw?.access?.mentor_groups ?? []).length > 0}
              unsaved={
                JSON.stringify([r.access?.admin_groups ?? [], r.access?.mentor_groups ?? [], r.access?.groups_act_as ?? null, r.calendar_edits?.act_as ?? null]) !==
                JSON.stringify([savedRaw?.access?.admin_groups ?? [], savedRaw?.access?.mentor_groups ?? [], savedRaw?.access?.groups_act_as ?? null, savedRaw?.calendar_edits?.act_as ?? null])
              }
            />
            {!(r.access?.admins ?? []).map((a: string) => a.toLowerCase()).includes((me.email ?? "").toLowerCase()) &&
              ((r.access?.admin_groups ?? []).length ? (
                <p className="alert alert-warn">You ({me.email}) aren't in the admin list. Saving checks that you're in an admin group, and is refused if you aren't, so you don't lock yourself out.</p>
              ) : (
                <p className="alert alert-warn">You ({me.email}) aren't in the admin list; saving will be refused so you don't lock yourself out.</p>
              ))}
          </section>

          <StaffSlack />

          <section className="card" id="s-roster">
            <h3>Roster</h3>
            <p className="muted small">Who the bot treats as team members: expected to answer events, asked for permission slips, and offered transport.</p>
            <div className="grid-2">
              <MultiIdPicker
                label="Default user groups expected to respond"
                value={r.roster?.default_usergroups}
                options={usergroups}
                onChange={(v) => set(["roster", "default_usergroups"], v)}
                placeholder="S0123ABCD"
              />
              <ListInput
                label="Exclude these Slack users"
                value={r.roster?.exclude_slack_users}
                onChange={(v) => set(["roster", "exclude_slack_users"], v)}
                placeholder="U0123ABCD, U0456EFGH"
                hint="Slack user ids that never count as “no response” (e.g. mentors in the student group)."
              />
            </div>
          </section>

          <HubAppsEditor apps={APPS} raw={r} savedRaw={savedRaw} set={set} />

          <McpSettingsEditor apps={APPS} raw={r} set={set} />
          <TestDm />

          <h2 className="settings-group" id="s-attendance">
            Windup Attendance
          </h2>
          <section className="card" id="s-checkin">
            <h3>Check-in</h3>
            <NumberInput
              label="Check-in QR code changes every (seconds)"
              value={r.qr?.rotation_seconds}
              onChange={(v) => set(["qr", "rotation_seconds"], v)}
              placeholder="30"
              min={10}
              max={600}
              step={5}
              hint="10–600, default 30. Shorter makes a photo of the code useless sooner; longer is more forgiving for slow phones. A scanned code stays valid for at least 60 seconds."
            />
            <Checkbox
              label="Show names on the check-in screen"
              checked={r.qr?.show_names ?? true}
              onChange={(v) => set(["qr", "show_names"], v)}
              hint="Beside the QR code: who said they'd come but hasn't checked in, and who has, updated every few seconds. Shown as first name and last initial. Turn it off when the screen is somewhere the public can see it."
            />
            {(r.qr?.show_names ?? true) && (
              <Checkbox
                label="Show Slack profile pictures next to the names"
                checked={!!r.qr?.show_photos}
                onChange={(v) => set(["qr", "show_photos"], v)}
                hint="A small round picture from each person's Slack profile. People without one get their initials."
              />
            )}
          </section>

          <section className="card" id="s-slips">
            <h3>Permission slips</h3>
            <TextInput
              label="Drive folder id"
              mono
              value={r.slips?.drive_parent_folder}
              onChange={(v) => (v ? set(["slips", "drive_parent_folder"], v) : set(["slips"], undefined))}
              hint="Per-event folders are created inside this folder."
            />
            {r.slips?.drive_parent_folder && (
              <>
                <Checkbox
                  label="Link a pre-filled 4-H permission form"
                  checked={!!r.slips?.form}
                  onChange={(v) => set(["slips", "form"], v ? { club: "4-H Club" } : undefined)}
                  hint="The slip prompt links to the UNH 4-H Activity Youth Permission and Release Form with the student's name, the event, its dates, address and transport plan filled in. Admins can change the wording per event on its page."
                />
                {r.slips?.form && (
                  <>
                    <TextInput label="Club name on the form" value={r.slips.form.club} onChange={(v) => set(["slips", "form", "club"], v || undefined)} placeholder="Windup Robotics 4-H Club" />
                    <TextInput
                      label="Activity line"
                      value={r.slips.form.activity}
                      onChange={(v) => set(["slips", "form", "activity"], v || undefined)}
                      placeholder="{event} with the {club}."
                      hint="First line of the description. {event} is the event's title and {club} the club name."
                    />
                    <TextInput
                      label="When there's no team transport"
                      value={r.slips.form.no_transport}
                      onChange={(v) => set(["slips", "form", "no_transport"], v || undefined)}
                      placeholder="No transportation provided to/from event. Families are responsible before/after event."
                      hint="Used when Windup Transport isn't running rides for the event. Otherwise the form lists the team bus times and the ride options allowed."
                    />
                  </>
                )}
              </>
            )}
          </section>

          <section className="card" id="s-calendar-edits">
            <h3>Google Calendar edits</h3>
            <Checkbox
              label="Mark events cancelled on Google Calendar"
              checked={!!r.calendar_edits?.enabled}
              onChange={(v) => set(["calendar_edits", "enabled"], v)}
              hint="When an admin cancels an event on the dashboard, its calendar title becomes “❌ CANCELLED: …” with the reason at the top of the description. Reinstating puts it back. Guests aren't emailed."
            />
            <TextInput
              label="Edit the calendar as"
              value={r.calendar_edits?.act_as}
              onChange={(v) => set(["calendar_edits", "act_as"], v || undefined)}
              placeholder="admin@team3467.org"
              hint="A Google account that can edit the team calendar. Needs domain-wide delegation of the calendar.events scope to the bot's service account (see docs/SETUP.md)."
            />
          </section>

          <RosterReviewSettings rr={r.roster_review} set={set} usergroups={usergroups} />

          <h3 className="settings-subgroup" id="s-event-types">
            Event types
          </h3>
          <p className="muted small">The first type whose rules match a calendar event wins, so put the most specific types first.</p>
          {types.map((t, i) => (
            <EventTypeEditor
              key={i}
              anchorId={`s-type-${i}`}
              index={i}
              count={types.length}
              t={t}
              calendars={calendars}
              channels={channels}
              usergroups={usergroups}
              set={set}
              move={(to) => edit((doc) => moveItem(doc, ["event_types"], i, to))}
              remove={() => edit((doc) => removeItem(doc, ["event_types"], i))}
            />
          ))}
          <button
            type="button"
            className="btn"
            onClick={() =>
              edit((doc) =>
                appendItem(doc, ["event_types"], {
                  id: `type${types.length + 1}`,
                  name: "New type",
                  match: { title_contains: ["change me"] },
                  channel: channels[0]?.id ?? "C0000000000",
                  publish: { mode: "lead_time", lead: "7d", at: "09:00" },
                  reminders: [{ before: "24h" }],
                  checkin: { enabled: true, opens_before: "30m", late_after: "10m" },
                  counts_for_hours: true,
                }),
              )
            }
          >
            + Add event type
          </button>

          <Preview yaml={yaml} valid={validation.ok} id="s-attendance-preview" />

          <TransportSettingsEditor yaml={yaml ?? undefined} t={r.transport} appOff={!rawAppEnabled(r, "transport", APPS_OFF_BY_DEFAULT)} set={set} edit={edit} />

          <PurchasesSettingsEditor p={r.purchases} appOff={purchasesOff} set={set} />

          <CamSettingsEditor cam={r.cam} appOff={camOff} set={set} />

          <PitSettingsEditor p={r.pit} appOff={pitOff} set={set} channels={channels} usergroups={usergroups} />
          </div>
        </div>
      )}

      <section className="card save-bar" id="s-save" aria-label="Validation and save">
        {validation.ok ? (
          <p className="ok-text">✔ Settings are valid.</p>
        ) : (
          <div role="alert">
            <p className="error-text">Fix these before saving:</p>
            <ul className="errors">
              {validation.errors.map((e) => (
                <li key={e}>
                  <code>{e}</code>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="row-gap">
          <button type="button" className="btn btn-primary" disabled={!dirty || !validation.ok || save.kind === "saving"} onClick={doSave}>
            {save.kind === "saving" ? "Saving…" : "Save and commit"}
          </button>
          <button type="button" className="btn" disabled={!dirty} onClick={discard}>
            Discard changes
          </button>
          {dirty && <Badge tone="warn">Unsaved changes</Badge>}
        </div>
        {save.kind === "done" &&
          (save.res.committed ? (
            <p className="alert alert-good">
              Saved (version {save.res.version}) and committed
              {save.res.commitUrl ? (
                <>
                  {" "}
                  —{" "}
                  <a href={save.res.commitUrl} target="_blank" rel="noreferrer">
                    view commit ↗
                  </a>
                </>
              ) : (
                " (the repo already had this exact file)"
              )}
              .
            </p>
          ) : (
            <p className="alert alert-warn">
              Saved (version {save.res.version}) and active now, but not committed to GitHub: {save.res.commitError}
            </p>
          ))}
        {save.kind === "error" && (
          <div className="alert alert-error" role="alert">
            <span>{save.message}</span>
            {save.conflict && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  if (confirm("Reload the latest settings? Your unsaved edits will be lost.")) {
                    setSave({ kind: "idle" });
                    cfg.reload();
                  }
                }}
              >
                Reload
              </button>
            )}
          </div>
        )}
      </section>

      {tab === "yaml" && <Preview yaml={yaml} valid={validation.ok} />}

      <section className="card" id="s-history">
        <h2>History</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col">Source</th>
                <th scope="col">By</th>
                <th scope="col">When</th>
                <th scope="col">Commit</th>
              </tr>
            </thead>
            <tbody>
              {base.history.map((h) => (
                <tr key={`${h.version}-${h.source}-${h.updatedAt}`}>
                  <td>{h.version}</td>
                  <td>{h.source === "repo" ? "Repo (deploy)" : "Dashboard"}</td>
                  <td>{h.updatedBy ?? "—"}</td>
                  <td>{fmtDateTime(h.updatedAt)}</td>
                  <td>
                    {h.commitUrl ? (
                      <a href={h.commitUrl} target="_blank" rel="noreferrer">
                        commit ↗
                      </a>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function Preview({ yaml, valid, id }: { yaml: string; valid: boolean; id?: string }) {
  const [state, setState] = useState<{ loading: boolean; items: PreviewItemDto[] | null; error: string | null }>({ loading: false, items: null, error: null });
  const run = async () => {
    setState({ loading: true, items: null, error: null });
    try {
      const r = await api<{ items: PreviewItemDto[] }>("/api/config/preview", { method: "POST", body: { yaml } });
      setState({ loading: false, items: r.items, error: null });
    } catch (e) {
      setState({ loading: false, items: null, error: errorMessage(e) });
    }
  };
  const parsed = useMemo(() => {
    const r = parseConfigYaml(yaml);
    return r.ok ? new Map(r.config.event_types.map((t) => [t.id, t.name ?? t.id])) : new Map<string, string>();
  }, [yaml]);
  return (
    <section className="card" id={id}>
      <div className="page-header">
        <h3>Preview matching events</h3>
        <button type="button" className="btn btn-small" disabled={!valid || state.loading} onClick={run}>
          {state.loading ? "Checking calendar…" : "Run preview"}
        </button>
      </div>
      <p className="muted small">Shows the next 60 days of calendar events and which event type each matches with the settings on this page (saved or not).</p>
      {state.error && <ErrorBox message={state.error} />}
      {state.items &&
        (state.items.length === 0 ? (
          <div className="empty">No calendar events in the next 60 days.</div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Start</th>
                  <th scope="col">Calendar event</th>
                  <th scope="col">Type</th>
                  <th scope="col">Will be posted</th>
                </tr>
              </thead>
              <tbody>
                {state.items.map((i) => (
                  <tr key={`${i.calendarId}/${i.gcalEventId}`} className={i.typeId ? undefined : "row-muted"}>
                    <td className="nowrap">{fmtDateTime(i.start)}</td>
                    <td>{i.title}</td>
                    <td>{i.typeId ? parsed.get(i.typeId) ?? i.typeId : <span className="muted">no match</span>}</td>
                    <td>{i.alreadyPublished ? <Badge tone="good">Already posted</Badge> : i.plannedPublishAt ? fmtDateTime(i.plannedPublishAt) : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
    </section>
  );
}
