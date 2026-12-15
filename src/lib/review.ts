/**
 * Roster review and varsity letter / membership progress: season and month math, what an event counts
 * as (EventType.kind) and the requirement checklist built from computePeopleStats buckets.
 * Hours and attendance come only from computePeopleStats (src/api/data.ts); this file never counts them itself.
 */
import { DateTime } from "luxon";
import type { AppConfig, EventKind, EventType } from "../config/schema";
import type { EventRow } from "../db/types";
import type { BucketStats, PersonStats, ProgressRequirement, SeasonProgress } from "../api/types";

/** The season an instant falls in, named by the calendar year it starts in (Sep 2026 – Aug 2027 is 2026). */
export function seasonOf(cfg: AppConfig, ms: number): number {
  const d = DateTime.fromMillis(ms, { zone: cfg.timezone });
  return d.month >= cfg.roster_review.season_start_month ? d.year : d.year - 1;
}

/** "2026–27" (or "2026" when seasons start in January). */
export function seasonLabel(cfg: AppConfig, season: number): string {
  return cfg.roster_review.season_start_month === 1 ? String(season) : `${season}–${String((season + 1) % 100).padStart(2, "0")}`;
}

/** [start, end) of a season in ms. */
export function seasonRange(cfg: AppConfig, season: number): { from: number; to: number } {
  const start = DateTime.fromObject({ year: season, month: cfg.roster_review.season_start_month, day: 1 }, { zone: cfg.timezone });
  return { from: start.toMillis(), to: start.plus({ years: 1 }).toMillis() };
}

/** "YYYY-MM" in the team timezone. */
export function monthKey(cfg: AppConfig, ms: number): string {
  return DateTime.fromMillis(ms, { zone: cfg.timezone }).toFormat("yyyy-MM");
}

/** The twelve months of a season, as "YYYY-MM" with their [from, to) range. */
export function seasonMonths(cfg: AppConfig, season: number): { key: string; from: number; to: number }[] {
  const start = DateTime.fromObject({ year: season, month: cfg.roster_review.season_start_month, day: 1 }, { zone: cfg.timezone });
  return Array.from({ length: 12 }, (_, i) => {
    const m = start.plus({ months: i });
    return { key: m.toFormat("yyyy-MM"), from: m.toMillis(), to: m.plus({ months: 1 }).toMillis() };
  });
}

/** True when the event's month falls in the season's letter-hours window (season start through hours_end_month). */
export function inLetterWindow(cfg: AppConfig, ms: number): boolean {
  const start = cfg.roster_review.season_start_month;
  const end = cfg.roster_review.varsity.hours_end_month;
  const m = DateTime.fromMillis(ms, { zone: cfg.timezone }).month;
  // Offsets from the season start, so a window that wraps the new year (Sep..May) works.
  const off = (x: number) => (x - start + 12) % 12;
  return off(m) <= off(end);
}

/** What a check-in at this event counts as (District Event, fundraiser, outreach), or null. */
export function eventKind(t: EventType | null | undefined, ev: Pick<EventRow, "title">): EventKind | null {
  if (!t?.kind) return null;
  const words = t.kind_title_contains ?? [];
  if (words.length === 0) return t.kind;
  const title = ev.title.toLowerCase();
  return words.some((w) => title.includes(w.toLowerCase())) ? t.kind : null;
}

/** Bucket keys used by the roster review and progress: month, season and the season's letter window. */
export function reviewBuckets(cfg: AppConfig): (ev: EventRow) => string[] {
  return (ev) => {
    const season = seasonOf(cfg, ev.start_at);
    const keys = [`m:${monthKey(cfg, ev.start_at)}`, `s:${season}`];
    if (inLetterWindow(cfg, ev.start_at)) keys.push(`v:${season}`);
    return keys;
  };
}

export function emptyBucket(): BucketStats {
  return {
    eligibleEvents: 0,
    attendedEligible: 0,
    checkins: 0,
    hours: 0,
    coreHours: 0,
    bonusHours: 0,
    volunteerHours: 0,
    districtEvents: 0,
    fundraisers: 0,
    outreach: 0,
  };
}

/** Staff marks that feed progress: leadership per season, and seasons on the team before Windup. */
export interface ProgressMarks {
  leadership: Map<number, { note: string | null }>;
  priorSeasons: number;
}

export function qualifiedHours(cfg: AppConfig, b: BucketStats | undefined): number {
  if (!b) return 0;
  const cats = new Set(cfg.roster_review.varsity.hours_categories);
  const h = (cats.has("core") ? b.coreHours : 0) + (cats.has("bonus") ? b.bonusHours : 0) + (cats.has("volunteer") ? b.volunteerHours : 0);
  return Math.round(h * 100) / 100;
}

/** A season counts toward "seasons of participation" when the person checked in to a core event in it. */
export function participatedSeasons(s: PersonStats, upTo: number): number[] {
  const out: number[] = [];
  for (const [k, b] of Object.entries(s.buckets ?? {})) {
    if (!k.startsWith("s:")) continue;
    const season = Number(k.slice(2));
    if (season <= upTo && (b.attendedEligible > 0 || b.coreHours > 0)) out.push(season);
  }
  return out.sort();
}

/**
 * Varsity letter and membership checklist for one person and season, from a computePeopleStats result that was
 * run with reviewBuckets (all seasons loaded, so earlier seasons of participation are counted).
 */
export function buildProgress(cfg: AppConfig, s: PersonStats | undefined, marks: ProgressMarks, season: number, now: number): SeasonProgress {
  const rr = cfg.roster_review;
  const range = seasonRange(cfg, season);
  const whole = s?.buckets?.[`s:${season}`] ?? emptyBucket();
  const letter = s?.buckets?.[`v:${season}`] ?? emptyBucket();
  const req = (id: string, label: string, have: number, need: number, extra: Partial<ProgressRequirement> = {}): ProgressRequirement => ({
    id,
    label,
    have,
    need,
    done: have >= need,
    ...extra,
  });

  let varsity: SeasonProgress["varsity"] = null;
  if (rr.varsity.enabled) {
    const v = rr.varsity;
    const seasons = s ? participatedSeasons(s, season).length : 0;
    const lead = marks.leadership.get(season);
    const list: ProgressRequirement[] = [
      req("hours", `${v.hours_required} qualified meeting hours`, qualifiedHours(cfg, letter), v.hours_required, { unit: "hours" }),
      req("district_events", `${v.district_events} District Events`, letter.districtEvents, v.district_events),
      req("fundraisers", v.fundraisers === 1 ? "A team fundraiser" : `${v.fundraisers} team fundraisers`, letter.fundraisers, v.fundraisers),
      req("outreach", v.outreach === 1 ? "An outreach event" : `${v.outreach} outreach events`, letter.outreach, v.outreach),
      req("seasons", `${v.seasons} seasons on the team`, seasons + marks.priorSeasons, v.seasons, {
        hint: marks.priorSeasons > 0 ? `includes ${marks.priorSeasons} before Windup` : null,
      }),
    ].filter((r) => r.need > 0);
    if (v.leadership) list.push(req("leadership", "Leadership role or project", lead ? 1 : 0, 1, { manual: true, hint: lead?.note ?? null }));
    const monthName = (m: number) => DateTime.fromObject({ year: 2000, month: m, day: 1 }).toFormat("LLLL");
    varsity = {
      requirements: list,
      met: list.filter((r) => r.done).length,
      total: list.length,
      hoursCategories: v.hours_categories,
      hoursWindow: `${monthName(rr.season_start_month)} to ${monthName(v.hours_end_month)}`,
    };
  }

  const m = rr.membership;
  const mlist: ProgressRequirement[] = [
    req("outreach", m.outreach === 1 ? "An outreach event" : `${m.outreach} outreach events`, whole.outreach, m.outreach),
    req("fundraisers", m.fundraisers === 1 ? "Help with a fundraiser" : `Help with ${m.fundraisers} fundraisers`, whole.fundraisers, m.fundraisers),
  ].filter((r) => r.need > 0);

  return {
    season,
    label: seasonLabel(cfg, season),
    from: range.from,
    to: range.to,
    ended: now >= range.to,
    varsity,
    membership: { requirements: mlist, met: mlist.filter((r) => r.done).length, total: mlist.length },
  };
}
