/** Idempotency records for scheduled jobs (table job_runs). */
import type { Env } from "../env";

export async function jobRan(env: Env, job: string, key: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job = ?1 AND run_key = ?2").bind(job, key).first());
}

export async function recordJob(env: Env, job: string, key: string, at: number): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO job_runs (job, run_key, ran_at) VALUES (?1, ?2, ?3)").bind(job, key, at).run();
}
