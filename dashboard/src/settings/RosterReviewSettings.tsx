import type { Path } from "./yamlDoc";
import { Checkbox, MultiIdPicker, NumberInput, Select, type PickOption } from "./fields";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthOptions = MONTHS.map((m, i) => ({ value: String(i + 1), label: m }));
const HOURS_SETS = {
  core: ["core"],
  core_bonus: ["core", "bonus"],
  all: ["core", "bonus", "volunteer"],
} as const;
type HoursSet = keyof typeof HOURS_SETS;

function hoursSet(v: unknown): HoursSet {
  const list = Array.isArray(v) ? [...v].sort().join(",") : "bonus,core";
  if (list === "core") return "core";
  if (list === "bonus,core,volunteer") return "all";
  return "core_bonus";
}

/** Settings → Windup Attendance → Roster review and letters (config `roster_review`). */
export function RosterReviewSettings({ rr, set, usergroups }: { rr: any; set: (path: Path, value: unknown) => void; usergroups: PickOption[] }) {
  const v = rr?.varsity ?? {};
  const m = rr?.membership ?? {};
  const p = (...k: (string | number)[]): Path => ["roster_review", ...k];
  return (
    <section className="card" id="s-roster-review">
      <h3>Roster review and letters</h3>
      <p className="muted small">
        The Roster review page shows each student's core attendance per month. District Events, fundraisers and outreach are counted from check-ins at
        event types marked with what they count as (in each event type's Check-in and hours).
      </p>
      <div className="grid-2">
        <NumberInput
          label="Flag attendance below (%)"
          value={rr?.threshold === undefined ? undefined : Math.round(rr.threshold * 100)}
          onChange={(x) => set(p("threshold"), x === undefined ? undefined : Math.min(100, Math.max(0, x)) / 100)}
          placeholder="50"
          min={0}
          max={100}
          step={5}
        />
        <Select
          label="Season starts in"
          value={String(rr?.season_start_month ?? 9)}
          options={monthOptions}
          onChange={(x) => set(p("season_start_month"), x === "9" ? undefined : Number(x))}
          hint="A season runs twelve months from here."
        />
        <MultiIdPicker
          label="Students to review (user groups)"
          value={rr?.usergroups}
          options={usergroups}
          onChange={(x) => set(p("usergroups"), x.length ? x : undefined)}
          placeholder="S0123ABCD"
          hint="Only members of these groups are reviewed, so mentors are left out. Empty: the Roster's default user groups. Excluded Slack users are always left out."
        />
      </div>

      <h4>Membership (each season)</h4>
      <div className="grid-2">
        <NumberInput label="Outreach events" value={m.outreach} onChange={(x) => set(p("membership", "outreach"), x)} placeholder="1" min={0} max={20} step={1} />
        <NumberInput label="Fundraisers" value={m.fundraisers} onChange={(x) => set(p("membership", "fundraisers"), x)} placeholder="1" min={0} max={20} step={1} />
      </div>

      <h4>Varsity letter</h4>
      <Checkbox label="Show varsity letter progress" checked={v.enabled !== false} onChange={(x) => set(p("varsity", "enabled"), x ? undefined : false)} />
      {v.enabled !== false && (
        <>
          <div className="grid-2">
            <NumberInput label="Qualified meeting hours" value={v.hours_required} onChange={(x) => set(p("varsity", "hours_required"), x)} placeholder="400" min={0} max={5000} step={10} />
            <Select
              label="Hours that count"
              value={hoursSet(v.hours_categories)}
              options={[
                { value: "core", label: "Core only" },
                { value: "core_bonus", label: "Core and bonus (default)" },
                { value: "all", label: "Core, bonus and volunteer" },
              ]}
              onChange={(x) => set(p("varsity", "hours_categories"), x === "core_bonus" ? undefined : [...HOURS_SETS[x]])}
              hint="Bonus events are extra meetings. Check-ins marked Not productive never count."
            />
            <Select
              label="Hours count through"
              value={String(v.hours_end_month ?? 5)}
              options={monthOptions}
              onChange={(x) => set(p("varsity", "hours_end_month"), x === "5" ? undefined : Number(x))}
              hint="From the start of the season through the end of this month."
            />
            <NumberInput label="District Events" value={v.district_events} onChange={(x) => set(p("varsity", "district_events"), x)} placeholder="2" min={0} max={20} step={1} />
            <NumberInput label="Fundraisers" value={v.fundraisers} onChange={(x) => set(p("varsity", "fundraisers"), x)} placeholder="1" min={0} max={20} step={1} />
            <NumberInput label="Outreach events" value={v.outreach} onChange={(x) => set(p("varsity", "outreach"), x)} placeholder="1" min={0} max={20} step={1} />
            <NumberInput
              label="Seasons on the team"
              value={v.seasons}
              onChange={(x) => set(p("varsity", "seasons"), x)}
              placeholder="2"
              min={0}
              max={8}
              step={1}
              hint="Counting this one. Seasons with a core check-in count; admins enter earlier seasons on the student's page."
            />
          </div>
          <Checkbox
            label="Ask for a leadership role or project"
            checked={v.leadership !== false}
            onChange={(x) => set(p("varsity", "leadership"), x ? undefined : false)}
            hint="An admin ticks it on the student's page under People."
          />
        </>
      )}
    </section>
  );
}
