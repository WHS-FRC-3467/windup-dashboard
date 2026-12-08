/** Idempotency records for scheduled jobs (table job_runs). */
import type { Env } from "../env";

export async function jobRan(env: Env, job: string, key: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job = ?1 AND run_key = ?2").bind(job, key).first());
}

/** Which of `keys` have run, in one query however many keys (#36). */
export async function jobsRan(env: Env, job: string, keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const { results } = await env.DB.prepare("SELECT run_key FROM job_runs WHERE job = ?1 AND run_key IN (SELECT value FROM json_each(?2))")
    .bind(job, JSON.stringify(keys))
    .all<{ run_key: string }>();
  return new Set(results.map((r) => r.run_key));
}

/** recordJob for many keys, as one D1 batch (#36). */
export async function recordJobs(env: Env, job: string, keys: string[], at: number): Promise<void> {
  if (!keys.length) return;
  await env.DB.batch(keys.map((k) => env.DB.prepare("INSERT OR IGNORE INTO job_runs (job, run_key, ran_at) VALUES (?1, ?2, ?3)").bind(job, k, at)));
}

export async function recordJob(env: Env, job: string, key: string, at: number): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO job_runs (job, run_key, ran_at) VALUES (?1, ?2, ?3)").bind(job, key, at).run();
}
