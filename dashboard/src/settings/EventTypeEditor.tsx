import type { Path } from "./yamlDoc";
import { Checkbox, IdPicker, ListInput, MultiIdPicker, NumberInput, Select, TextInput, type PickOption } from "./fields";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const DUR_HINT = 'e.g. "30m", "24h", "21d"';

const reminderList = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((r) => (r && typeof r === "object" ? String((r as any).before ?? "") : String(r))).filter(Boolean) : [];
const toReminders = (list: string[]) => list.map((before) => ({ before }));

export interface EventTypeEditorProps {
  /** id for the Settings page's section nav. */
  anchorId?: string;
  index: number;
  count: number;
  t: any;
  calendars: string[];
  channels: PickOption[];
  usergroups: PickOption[];
  set: (path: Path, value: unknown) => void;
  move: (to: number) => void;
  remove: () => void;
}

export function EventTypeEditor({ anchorId, index, count, t, calendars, channels, usergroups, set, move, remove }: EventTypeEditorProps) {
  const p = (...rest: Path): Path => ["event_types", index, ...rest];
  const mode: "weekly" | "lead_time" | undefined = t?.publish?.mode;
  const slip = t?.permission_slip;
  const lock = t?.response_lock;
  // Locks after the start when after_start is set to more than zero.
  const lockAfter = !!lock?.after_start && !/^0+[mhdw]$/.test(String(lock.after_start));
  const lockAmount: string = String((lockAfter ? lock?.after_start : lock?.before_start) ?? "0m");
  const checkin = t?.checkin ?? {};
  const title = t?.name || t?.id || `Type ${index + 1}`;

  return (
    <details className="card type-card" id={anchorId} open={count <= 3}>
      <summary>
        <span className="type-title">
          <span className="muted small">#{index + 1}</span> {title}
          {t?.id && t?.name && <code className="small">{t.id}</code>}
        </span>
        <span className="row-actions" onClick={(e) => e.preventDefault()}>
          <button type="button" className="btn btn-small btn-ghost" disabled={index === 0} onClick={() => move(index - 1)} aria-label={`Move ${title} up`}>
            ↑
          </button>
          <button type="button" className="btn btn-small btn-ghost" disabled={index === count - 1} onClick={() => move(index + 1)} aria-label={`Move ${title} down`}>
            ↓
          </button>
          <button
            type="button"
            className="btn btn-small btn-ghost danger"
            disabled={count <= 1}
            onClick={() => confirm(`Remove the event type "${title}"?`) && remove()}
            aria-label={`Remove ${title}`}
          >
            Remove
          </button>
        </span>
      </summary>

      <div className="grid-2">
        <TextInput label="Id" mono value={t?.id} onChange={(v) => set(p("id"), v)} hint="lowercase letters, digits, - and _; stored on events, avoid renaming" />
        <TextInput label="Name" value={t?.name} onChange={(v) => set(p("name"), v)} placeholder={t?.id} />
        <TextInput label="Emoji" value={t?.emoji} onChange={(v) => set(p("emoji"), v)} placeholder="🏆" hint="Shown before the event title in Slack posts. Optional." />
      </div>

      <fieldset>
        <legend>Which calendar events match</legend>
        <div className="grid-2">
          <ListInput label="Title contains any of" value={t?.match?.title_contains} onChange={(v) => set(p("match", "title_contains"), v)} placeholder="meeting, build session" />
          <ListInput label="…but not if the title contains" value={t?.match?.title_excludes} onChange={(v) => set(p("match", "title_excludes"), v)} />
          <ListInput label="Description contains any of" value={t?.match?.description_contains} onChange={(v) => set(p("match", "description_contains"), v)} placeholder="#competition" />
          <TextInput label="Title regex (advanced)" mono value={t?.match?.title_regex} onChange={(v) => set(p("match", "title_regex"), v)} />
          {calendars.length > 1 && (
            <Select
              label="Only from calendar"
              value={t?.match?.calendar ?? ""}
              options={[{ value: "", label: "Any calendar" }, ...calendars.map((c) => ({ value: c, label: c }))]}
              onChange={(v) => set(p("match", "calendar"), v)}
            />
          )}
        </div>
        <ListInput
          label="Blackout entries"
          value={t?.blackout?.title_contains}
          onChange={(v) => set(p("blackout"), v.length ? { title_contains: v } : undefined)}
          placeholder="NO 3467 Meeting"
          hint="Calendar entries that cancel this type's events that day, e.g. 'NO 3467 Meeting'"
        />
      </fieldset>

      <fieldset>
        <legend>Slack</legend>
        <div className="grid-2">
          <IdPicker label="Channel" value={t?.channel} options={channels} onChange={(v) => set(p("channel"), v)} placeholder="C0123ABCD" />
          <MultiIdPicker
            label="Who should respond (user groups)"
            value={t?.audience?.usergroups}
            options={usergroups}
            onChange={(v) => set(p("audience"), v.length ? { usergroups: v } : undefined)}
            placeholder="S0123ABCD"
            hint="Leave empty to use the roster's default groups."
          />
        </div>
      </fieldset>

      <fieldset>
        <legend>When to post</legend>
        <div className="grid-3">
          <Select
            label="Publish mode"
            value={mode}
            options={[
              { value: "weekly", label: "Weekly (all events in the coming week)" },
              { value: "lead_time", label: "Lead time (a set time before each event)" },
            ]}
            onChange={(v) =>
              set(p("publish"), v === "weekly" ? { mode: "weekly", day: "sunday", at: "18:00", horizon: "7d" } : { mode: "lead_time", lead: "21d", at: "09:00" })
            }
          />
          {mode === "weekly" && (
            <>
              <Select label="Day" value={t.publish.day} options={WEEKDAYS.map((d) => ({ value: d, label: d[0].toUpperCase() + d.slice(1) }))} onChange={(v) => set(p("publish", "day"), v)} />
              <TextInput label="At (HH:MM)" mono value={t.publish.at} onChange={(v) => set(p("publish", "at"), v)} placeholder="18:00" />
              <TextInput label="Looks ahead" mono value={t.publish.horizon} onChange={(v) => set(p("publish", "horizon"), v)} placeholder="7d" hint={DUR_HINT} />
              <Checkbox
                label="Post events added after the weekly run"
                checked={t.publish.publish_late_additions !== false}
                onChange={(v) => set(p("publish", "publish_late_additions"), v)}
              />
            </>
          )}
          {mode === "lead_time" && (
            <>
              <TextInput label="Post this long before" mono value={t.publish.lead} onChange={(v) => set(p("publish", "lead"), v)} placeholder="21d" hint={DUR_HINT} />
              <TextInput label="At (HH:MM)" mono value={t.publish.at} onChange={(v) => set(p("publish", "at"), v)} placeholder="09:00" />
            </>
          )}
        </div>
      </fieldset>

      <fieldset>
        <legend>Reminders and responses</legend>
        <div className="grid-2">
          <ListInput
            label="Remind people who haven't answered, this long before"
            value={reminderList(t?.reminders)}
            onChange={(v) => set(p("reminders"), toReminders(v))}
            placeholder="7d, 24h"
            hint={DUR_HINT}
          />
          <div>
            <Checkbox label="Close responses at a set time" checked={!!lock} onChange={(v) => set(p("response_lock"), v ? { before_start: "0m" } : undefined)} />
            {lock && (
              <div className="grid-2">
                <Select
                  label="Close responses"
                  value={lockAfter ? "after" : "before"}
                  options={[
                    { value: "before", label: "Before the start" },
                    { value: "after", label: "After the start" },
                  ]}
                  onChange={(v) => set(p("response_lock"), v === "after" ? { after_start: lockAmount === "0m" ? "15m" : lockAmount } : { before_start: lockAmount })}
                />
                <TextInput
                  label={lockAfter ? "This long after start" : "This long before start"}
                  mono
                  value={lockAmount}
                  onChange={(v) => set(p("response_lock"), lockAfter ? { after_start: v } : { before_start: v })}
                  hint={lockAfter ? '"15m" = answers can change until 15 minutes in' : '"0m" = at the start'}
                />
              </div>
            )}
          </div>
        </div>
      </fieldset>

      <fieldset>
        <legend>Permission slip</legend>
        <Checkbox
          label="Attendees need a permission slip"
          checked={!!slip?.required || (!!slip && slip.required === undefined)}
          onChange={(v) => set(p("permission_slip"), v ? { required: true, deadline_before: slip?.deadline_before ?? "7d", reminders: slip?.reminders ?? [{ before: "3d" }, { before: "1d" }] } : undefined)}
        />
        {slip && (
          <div className="grid-2">
            <TextInput label="Due this long before the event" mono value={slip.deadline_before} onChange={(v) => set(p("permission_slip", "deadline_before"), v)} placeholder="7d" />
            <ListInput
              label="Slip reminders (before the deadline)"
              value={reminderList(slip.reminders)}
              onChange={(v) => set(p("permission_slip", "reminders"), toReminders(v))}
              placeholder="3d, 1d"
            />
          </div>
        )}
      </fieldset>

      <fieldset>
        <legend>Check-in and hours</legend>
        <Checkbox label="QR check-in" checked={checkin.enabled !== false} onChange={(v) => set(p("checkin", "enabled"), v)} />
        {checkin.enabled !== false && (
          <div className="grid-2">
            <TextInput label="Window opens this long before start" mono value={checkin.opens_before} onChange={(v) => set(p("checkin", "opens_before"), v)} placeholder="30m" />
            <TextInput label="Late after start + " mono value={checkin.late_after} onChange={(v) => set(p("checkin", "late_after"), v)} placeholder="10m" />
          </div>
        )}
        <Checkbox label="Counts toward hours" checked={t?.counts_for_hours !== false} onChange={(v) => set(p("counts_for_hours"), v)} />
        {t?.counts_for_hours !== false && (
          <Select
            label="Hours count as"
            value={t?.hours_category ?? "core"}
            options={[
              { value: "core", label: "Core hours (counts toward attendance rate)" },
              { value: "bonus", label: "Bonus hours (optional, extra credit)" },
              { value: "volunteer", label: "Volunteer hours (optional, for lettering)" },
            ]}
            onChange={(v) => set(p("hours_category"), v === "core" ? undefined : v)}
            hint="Bonus and volunteer events still take signups and check-ins, and their hours add to the total, but missing one never lowers attendance rate. Use them for drive-team-only or extra Sunday meetings and outreach."
          />
        )}
        <Select
          label="Counts as (membership and varsity letter)"
          value={t?.kind ?? "none"}
          options={[
            { value: "none", label: "Nothing special" },
            { value: "district_event", label: "District Event" },
            { value: "fundraiser", label: "Team fundraiser" },
            { value: "outreach", label: "Outreach event" },
          ]}
          onChange={(v) => set(p("kind"), v === "none" ? undefined : v)}
          hint="A check-in at these events counts toward the Roster review's membership and varsity letter requirements. Volunteering at an event the team competes in is not outreach."
        />
        {t?.kind && (
          <ListInput
            label="Only events whose title contains"
            value={t?.kind_title_contains}
            onChange={(v) => set(p("kind_title_contains"), v.length ? v : undefined)}
            placeholder="district"
            hint="Optional. Empty: every event of this type counts. For a competition type, “district” leaves out scrimmages and offseason events."
          />
        )}
        {t?.counts_for_hours !== false && (
          <NumberInput
            label="Hours per day for all-day events"
            value={t?.all_day_hours_per_day}
            onChange={(v) => set(p("all_day_hours_per_day"), v)}
            placeholder="8"
            min={0}
            max={24}
          />
        )}
      </fieldset>
    </details>
  );
}
