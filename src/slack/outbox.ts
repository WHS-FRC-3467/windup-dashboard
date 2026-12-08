/**
 * DM outbox (table dm_outbox, migration 0024).
 *
 * Why: a Worker invocation on Cloudflare's free plan may make 50 subrequests, and Slack calls and
 * D1 queries both count. One DM is two Slack calls (conversations.open + chat.postMessage), so a
 * reminder to 40 people cannot be sent by the cron run that found it due: the run would fail
 * partway and, because the reminder is claimed first, the rest would never be sent.
 *
 * So anything that DMs many people queues the DMs here with `queueDms` (one D1 batch), and
 * `drainDmOutbox` sends up to DRAIN_MAX of them per run. The drain has a cron trigger of its own
 * (every minute, see `scheduled` in src/index.ts), so it gets its own 50 subrequests:
 *   1 batch to claim + 2 Slack calls per DM + 1 batch to log and delete.
 *
 * Delivery is at most once, like the reminders themselves: a row is claimed before it is sent. If
 * Slack refuses (or the send fails) the row is logged as failed, or released for another try when
 * that is safe (rate limit, network error). A row whose run died before the result was recorded
 * is not re-sent, since it may already have arrived; it is logged as "not confirmed".
 *
 * A single DM in answer to something one person did (a slip prompt, a confirmation) still goes
 * straight through SlackClient.postDm.
 */
import type { Env } from "../env";
import { SlackApiError, SlackClient, type Block } from "./api";
import { dmPlainText, type DmMeta } from "./dmLog";

export interface QueuedDm {
  userId: string;
  text: string;
  blocks?: Block[];
  meta: DmMeta;
}

/**
 * The cron trigger that only sends queued DMs (wrangler.toml [triggers]). It is a trigger of its
 * own so the sends get a whole invocation's subrequests, apart from the 5-minute jobs.
 * It lives here, not in src/index.ts: the Workers runtime refuses to start a Worker whose entry
 * module exports anything but handlers.
 */
export const DM_OUTBOX_CRON = "* * * * *";

/** DMs sent per drain run. 20 × 2 Slack calls + 2 D1 batches = 42 of the 50 subrequests. */
export const DRAIN_MAX = 20;
/** Sends started per DM before it is given up on. */
export const MAX_ATTEMPTS = 3;
/** A row claimed this long ago belongs to a run that died before recording what happened. */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Statements per D1 batch when queueing. */
const QUEUE_CHUNK = 50;
/** The 5-minute run sends a few itself when the oldest waiting DM is this old (see drainIfStuck). */
export const STUCK_AFTER_MS = 4 * 60_000;
const STUCK_DRAIN_MAX = 5;

/** Slack errors worth another try later; anything else (unknown user, deactivated account) is final. */
const RETRYABLE = new Set(["ratelimited", "rate_limited", "service_unavailable", "internal_error", "fatal_error", "request_timeout"]);

interface OutboxRow {
  id: number;
  user_id: string;
  text: string;
  blocks: string | null;
  kind: string;
  event_id: string | null;
  attempts: number;
}

/** Queue DMs for the next drain runs. One D1 batch per 50 DMs. Returns how many were queued. */
export async function queueDms(env: Env, dms: QueuedDm[], now = Date.now()): Promise<number> {
  for (let i = 0; i < dms.length; i += QUEUE_CHUNK) {
    await env.DB.batch(
      dms.slice(i, i + QUEUE_CHUNK).map((d) =>
        env.DB.prepare("INSERT INTO dm_outbox (user_id, text, blocks, kind, event_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(
          d.userId,
          d.text,
          d.blocks ? JSON.stringify(d.blocks) : null,
          d.meta.kind,
          d.meta.eventId ?? null,
          now,
        ),
      ),
    );
  }
  return dms.length;
}

export interface DrainSummary {
  sent: number;
  /** Given up on: Slack refused, or it failed MAX_ATTEMPTS times. */
  failed: number;
  /** Put back for a later run (rate limit, network error, or this run's budget ran out). */
  released: number;
  /** Rows from a run that died mid-send, now logged as not confirmed. */
  stale: number;
}

function parseBlocks(json: string | null): Block[] | undefined {
  if (!json) return undefined;
  try {
    const b = JSON.parse(json);
    return Array.isArray(b) ? (b as Block[]) : undefined;
  } catch {
    return undefined;
  }
}

function logStmt(env: Env, r: OutboxRow, ok: boolean, error: string | null, at: number): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO dm_log (user_id, kind, event_id, text, ok, error, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)").bind(
    r.user_id,
    r.kind,
    r.event_id,
    dmPlainText(r.text, parseBlocks(r.blocks)),
    ok ? 1 : 0,
    error,
    at,
  );
}

/**
 * Send waiting DMs, oldest first, within one invocation's subrequest budget. Never throws.
 * `max` lowers the number sent (the 5-minute run's fallback uses it); `fetchImpl` is for tests.
 */
export async function drainDmOutbox(env: Env, now = Date.now(), opts: { max?: number; fetchImpl?: typeof fetch } = {}): Promise<DrainSummary> {
  const s: DrainSummary = { sent: 0, failed: 0, released: 0, stale: 0 };
  const max = Math.max(1, Math.min(opts.max ?? DRAIN_MAX, DRAIN_MAX));
  const fetchBudget = 2 * max + 2;
  let rows: OutboxRow[];
  try {
    const staleBefore = now - STALE_CLAIM_MS;
    const [staleR, , claimR] = await env.DB.batch<OutboxRow>([
      // Rows a dead run left claimed: the DM may or may not have arrived, so don't send it again.
      env.DB.prepare(
        `INSERT INTO dm_log (user_id, kind, event_id, text, ok, error, at)
         SELECT user_id, kind, event_id, text, 0, 'Not confirmed: the send was interrupted', ?2 FROM dm_outbox WHERE claimed_at IS NOT NULL AND claimed_at < ?1`,
      ).bind(staleBefore, now),
      env.DB.prepare("DELETE FROM dm_outbox WHERE claimed_at IS NOT NULL AND claimed_at < ?1").bind(staleBefore),
      env.DB.prepare(
        `UPDATE dm_outbox SET claimed_at = ?1, attempts = attempts + 1
         WHERE id IN (SELECT id FROM dm_outbox WHERE claimed_at IS NULL ORDER BY id LIMIT ?2)
         RETURNING id, user_id, text, blocks, kind, event_id, attempts`,
      ).bind(now, max),
    ]);
    s.stale = staleR.meta?.changes ?? 0;
    rows = (claimR.results ?? []).slice().sort((a, b) => a.id - b.id);
  } catch (e) {
    console.error("DM outbox: could not claim rows", e);
    return s;
  }
  if (rows.length === 0) return s;

  // Count this run's Slack calls so a rate-limit retry can't push it over the subrequest limit.
  let fetches = 0;
  const base: typeof fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const client = new SlackClient(env.SLACK_BOT_TOKEN, (input, init) => {
    fetches++;
    return base(input, init);
  });

  const done: D1PreparedStatement[] = [];
  const finishedIds: number[] = [];
  const releaseIds: number[] = [];
  let stop = false;
  for (const r of rows) {
    if (stop || fetches + 2 > fetchBudget) {
      // Not attempted: hand it back without counting an attempt.
      releaseIds.push(r.id);
      continue;
    }
    try {
      await client.sendDm(r.user_id, r.text, parseBlocks(r.blocks));
      done.push(logStmt(env, r, true, null, now));
      finishedIds.push(r.id);
      s.sent++;
    } catch (e) {
      const code = e instanceof SlackApiError ? e.code : null;
      const retryable = code === null || RETRYABLE.has(code);
      // Slack is pushing back or the network is failing: stop this run rather than fail the rest.
      if (retryable) stop = true;
      if (retryable && r.attempts < MAX_ATTEMPTS) {
        done.push(env.DB.prepare("UPDATE dm_outbox SET claimed_at = NULL WHERE id = ?1").bind(r.id));
        s.released++;
      } else {
        done.push(logStmt(env, r, false, (e as Error).message, now));
        finishedIds.push(r.id);
        s.failed++;
        console.error(`DM outbox: giving up on a ${r.kind} DM to ${r.user_id}`, e);
      }
    }
  }
  if (finishedIds.length) done.push(env.DB.prepare(`DELETE FROM dm_outbox WHERE id IN (${finishedIds.map(() => "?").join(",")})`).bind(...finishedIds));
  if (releaseIds.length) {
    done.push(
      env.DB.prepare(`UPDATE dm_outbox SET claimed_at = NULL, attempts = attempts - 1 WHERE id IN (${releaseIds.map(() => "?").join(",")})`).bind(...releaseIds),
    );
    s.released += releaseIds.length;
  }
  try {
    if (done.length) await env.DB.batch(done);
  } catch (e) {
    // The rows stay claimed and are logged as "not confirmed" by a later run, never re-sent.
    console.error("DM outbox: could not record results", e);
  }
  return s;
}

/**
 * Safety net, called at the end of the 5-minute run: if DMs have waited longer than the
 * every-minute drain should ever leave them, that cron trigger is missing (an older wrangler.toml)
 * or failing, so send a few from here. Costs one query when nothing is stuck.
 */
export async function drainIfStuck(env: Env, now = Date.now()): Promise<DrainSummary | null> {
  const oldest = await env.DB.prepare("SELECT MIN(created_at) AS t FROM dm_outbox WHERE claimed_at IS NULL").first<{ t: number | null }>();
  if (oldest?.t == null || now - oldest.t < STUCK_AFTER_MS) return null;
  console.warn("DM outbox: DMs have been waiting over 4 minutes. Is the every-minute cron trigger in wrangler.toml deployed?");
  return drainDmOutbox(env, now, { max: STUCK_DRAIN_MAX });
}
