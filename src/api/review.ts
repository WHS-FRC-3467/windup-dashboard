/**
 * Roster review (monthly core attendance per student, staff notes) and varsity letter / membership
 * progress. Mounted in the staff API (src/api/routes.ts), so every route needs a mentor; ticking
 * leadership and setting seasons before Windup need an admin.
 *   GET /api/roster-review?season=2026            months × students, flags, notes, progress summary
 *   PUT /api/roster-review/notes                  { userId, month, note } (mentors; empty note deletes)
 *   PUT /api/people/:userId/leadership            { season, done, note } (admins)
 *   PUT /api/people/:userId/prior-seasons         { seasons } (admins)
 * All counting goes through computePeopleStats with reviewBuckets; nothing here counts hours itself.
 */
import { Hono } from "hono";
import { z } from "zod";
import { DateTime } from "luxon";
import type { AppEnv, Env } from "../env";
import type { AppConfig } from "../config/schema";
import { getConfig } from "../config/load";
import { audit, requireAdmin } from "../auth/session";
import { buildProgress, emptyBucket, reviewBuckets, seasonLabel, seasonMonths, seasonOf, type ProgressMarks } from "../lib/review";
import { computePeopleStats } from "./data";
import { jsonBody, queryParams } from "./http";
import type { BucketStats, PersonStats, ReviewCell, RosterReviewNote, RosterReviewPerson, RosterReviewResponse, SeasonProgress } from "./types";

export const NOTE_MAX = 2000;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

interface NoteRow {
  user_id: string;
  month: string;
  note: string;
  updated_by: string;
  updated_at: number;
}
const toNote = (r: NoteRow): RosterReviewNote => ({ userId: r.user_id, month: r.month, note: r.note, updatedBy: r.updated_by, updatedAt: Number(r.updated_at) });

/** Leadership ticks and seasons before Windup, for one person or everyone. */
export async function loadMarks(env: Env, userId?: string): Promise<Map<string, ProgressMarks>> {
  const where = userId ? " WHERE user_id = ?1" : "";
  const bind = <T extends D1PreparedStatement>(s: T) => (userId ? s.bind(userId) : s);
  const [lead, prior] = await env.DB.batch([
    bind(env.DB.prepare(`SELECT user_id, season, note FROM leadership_marks${where}`)),
    bind(env.DB.prepare(`SELECT user_id, seasons FROM prior_seasons${where}`)),
  ]);
  const out = new Map<string, ProgressMarks>();
  const get = (u: string) => {
    let m = out.get(u);
    if (!m) out.set(u, (m = { leadership: new Map(), priorSeasons: 0 }));
    return m;
  };
  for (const r of lead.results as { user_id: string; season: number; note: string | null }[]) get(r.user_id).leadership.set(Number(r.season), { note: r.note });
  for (const r of prior.results as { user_id: string; seasons: number }[]) get(r.user_id).priorSeasons = Number(r.seasons);
  return out;
}

export const noMarks = (): ProgressMarks => ({ leadership: new Map(), priorSeasons: 0 });

/** One person's stats (with review buckets) and this season's progress. */
export async function personWithProgress(
  env: Env,
  cfg: AppConfig,
  userId: string,
  now = Date.now(),
): Promise<{ stats: PersonStats | undefined; timeline: Awaited<ReturnType<typeof computePeopleStats>>["timeline"]; progress: SeasonProgress; priorSeasons: number }> {
  const [{ stats, timeline }, marks] = await Promise.all([computePeopleStats(env, cfg, { userId, now, buckets: reviewBuckets(cfg) }), loadMarks(env, userId)]);
  const m = marks.get(userId) ?? noMarks();
  const s = stats[0];
  return { stats: s, timeline, progress: buildProgress(cfg, s, m, seasonOf(cfg, now), now), priorSeasons: m.priorSeasons };
}

function cell(b: BucketStats | undefined, threshold: number, canFlag: boolean): ReviewCell {
  const x = b ?? emptyBucket();
  const rate = x.eligibleEvents > 0 ? x.attendedEligible / x.eligibleEvents : null;
  return { eligible: x.eligibleEvents, attended: x.attendedEligible, rate, coreHours: x.coreHours, flagged: canFlag && rate !== null && rate < threshold };
}

/**
 * Who the roster review covers: members of roster_review.usergroups (or, when that's empty,
 * roster.default_usergroups), less roster.exclude_slack_users. Returns null for "everyone": no groups
 * configured, or no members synced yet (so a fresh install still shows its people).
 */
export async function reviewedUserIds(env: Env, cfg: AppConfig): Promise<Set<string> | null> {
  const groups = cfg.roster_review.usergroups.length ? cfg.roster_review.usergroups : cfg.roster.default_usergroups;
  if (!groups.length) return null;
  const rows = (
    await env.DB.prepare(`SELECT DISTINCT user_id FROM usergroup_members WHERE usergroup_id IN (${groups.map((_, i) => `?${i + 1}`).join(", ")})`)
      .bind(...groups)
      .all<{ user_id: string }>()
  ).results;
  if (!rows.length) return null;
  const excluded = new Set(cfg.roster.exclude_slack_users);
  return new Set(rows.map((r) => r.user_id).filter((id) => !excluded.has(id)));
}

export async function rosterReview(env: Env, cfg: AppConfig, season: number | undefined, now = Date.now()): Promise<RosterReviewResponse> {
  const current = seasonOf(cfg, now);
  const want = season ?? current;
  const threshold = cfg.roster_review.threshold;
  const range = seasonMonths(cfg, want);
  // All seasons are loaded so earlier seasons of participation count toward the varsity letter.
  const [{ stats }, marks, span, notesR, reviewed] = await Promise.all([
    computePeopleStats(env, cfg, { now, buckets: reviewBuckets(cfg) }),
    loadMarks(env),
    env.DB.prepare("SELECT MIN(start_at) AS lo FROM events WHERE published_at IS NOT NULL").first<{ lo: number | null }>(),
    env.DB.prepare("SELECT * FROM roster_notes WHERE month >= ?1 AND month <= ?2 ORDER BY month, user_id")
      .bind(range[0].key, range[11].key)
      .all<NoteRow>(),
    reviewedUserIds(env, cfg),
  ]);

  const months = range.map((m) => ({
    key: m.key,
    label: DateTime.fromMillis(m.from, { zone: cfg.timezone }).toFormat("LLL"),
    started: m.from <= now,
    ended: m.to <= now,
  }));
  const shown = months.filter((m) => m.started);

  const people: RosterReviewPerson[] = [];
  for (const s of stats) {
    if (reviewed && !reviewed.has(s.userId)) continue;
    const yearB = s.buckets?.[`s:${want}`];
    const active = !!yearB && (yearB.eligibleEvents > 0 || yearB.checkins > 0);
    if (!active && !(s.rostered && want === current)) continue;
    const byMonth: Record<string, ReviewCell> = {};
    let flaggedMonths = 0;
    for (const m of shown) {
      const c = cell(s.buckets?.[`m:${m.key}`], threshold, m.ended);
      byMonth[m.key] = c;
      if (c.flagged) flaggedMonths++;
    }
    const p = buildProgress(cfg, s, marks.get(s.userId) ?? noMarks(), want, now);
    people.push({
      userId: s.userId,
      name: s.name,
      avatar: s.avatar,
      usergroups: s.usergroups,
      months: byMonth,
      year: cell(yearB, threshold, true),
      flaggedMonths,
      varsity: p.varsity && { met: p.varsity.met, total: p.varsity.total },
      membership: { met: p.membership.met, total: p.membership.total },
    });
  }

  const first = span?.lo != null ? seasonOf(cfg, Number(span.lo)) : current;
  const seasons: { season: number; label: string }[] = [];
  for (let y = current; y >= Math.min(first, current); y--) seasons.push({ season: y, label: seasonLabel(cfg, y) });

  return {
    season: want,
    label: seasonLabel(cfg, want),
    seasons,
    threshold,
    months: shown,
    people,
    notes: notesR.results.map(toNote),
    requirements: (() => {
      const blank = buildProgress(cfg, undefined, noMarks(), want, now);
      return {
        membership: blank.membership.requirements.map((r) => r.label),
        varsity: blank.varsity?.requirements.map((r) => r.label) ?? null,
        letterHoursWindow: blank.varsity?.hoursWindow ?? null,
      };
    })(),
  };
}

export async function notesFor(env: Env, userId: string): Promise<RosterReviewNote[]> {
  const r = await env.DB.prepare("SELECT * FROM roster_notes WHERE user_id = ?1 ORDER BY month DESC").bind(userId).all<NoteRow>();
  return r.results.map(toNote);
}

export const reviewRoutes = new Hono<AppEnv>();

const SeasonQuery = z.object({ season: z.coerce.number().int().min(2000).max(2100).optional() });

reviewRoutes.get("/roster-review", async (c) => {
  const { season } = queryParams(c, SeasonQuery);
  return c.json(await rosterReview(c.env, await getConfig(c.env), season));
});

// Mentors may write notes: the check-in conversations are held by two mentors.
const NoteBody = z.object({
  userId: z.string().regex(/^[UW][A-Z0-9]+$/, "a Slack user id"),
  month: z.string().regex(MONTH_RE, "YYYY-MM"),
  note: z.string().max(NOTE_MAX),
});
reviewRoutes.put("/roster-review/notes", async (c) => {
  const user = c.get("user")!;
  const { userId, month, note } = await jsonBody(c, NoteBody);
  const text = note.trim();
  if (text) {
    await c.env.DB.prepare(
      `INSERT INTO roster_notes (user_id, month, note, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (user_id, month) DO UPDATE SET note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
      .bind(userId, month, text, user.email, Date.now())
      .run();
  } else {
    await c.env.DB.prepare("DELETE FROM roster_notes WHERE user_id = ?1 AND month = ?2").bind(userId, month).run();
  }
  // The note text stays out of the audit log.
  await audit(c.env, user.email, text ? "roster_note_save" : "roster_note_delete", { userId, month });
  const row = text ? await c.env.DB.prepare("SELECT * FROM roster_notes WHERE user_id = ?1 AND month = ?2").bind(userId, month).first<NoteRow>() : null;
  return c.json({ note: row ? toNote(row) : null });
});

const LeadershipBody = z.object({
  season: z.number().int().min(2000).max(2100),
  done: z.boolean(),
  note: z.string().trim().max(200).optional(),
});
reviewRoutes.put("/people/:userId/leadership", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const userId = c.req.param("userId");
  const { season, done, note } = await jsonBody(c, LeadershipBody);
  if (done) {
    await c.env.DB.prepare(
      `INSERT INTO leadership_marks (user_id, season, note, marked_by, marked_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (user_id, season) DO UPDATE SET note = excluded.note, marked_by = excluded.marked_by, marked_at = excluded.marked_at`,
    )
      .bind(userId, season, note || null, user.email, Date.now())
      .run();
  } else {
    await c.env.DB.prepare("DELETE FROM leadership_marks WHERE user_id = ?1 AND season = ?2").bind(userId, season).run();
  }
  await audit(c.env, user.email, done ? "leadership_mark" : "leadership_unmark", { userId, season });
  return c.json({ ok: true });
});

const PriorBody = z.object({ seasons: z.number().int().min(0).max(8) });
reviewRoutes.put("/people/:userId/prior-seasons", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const userId = c.req.param("userId");
  const { seasons } = await jsonBody(c, PriorBody);
  if (seasons > 0) {
    await c.env.DB.prepare(
      `INSERT INTO prior_seasons (user_id, seasons, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (user_id) DO UPDATE SET seasons = excluded.seasons, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
      .bind(userId, seasons, user.email, Date.now())
      .run();
  } else {
    await c.env.DB.prepare("DELETE FROM prior_seasons WHERE user_id = ?1").bind(userId).run();
  }
  await audit(c.env, user.email, "prior_seasons_set", { userId, seasons });
  return c.json({ ok: true });
});
