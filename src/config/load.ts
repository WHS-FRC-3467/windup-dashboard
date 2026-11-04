/**
 * Runtime config loading.
 *
 * Source of truth at runtime is the `config` table in D1 (so dashboard saves apply
 * immediately). The repo copy (config/config.yaml) is bundled into the Worker at
 * deploy time. If the bundled file's hash differs from the last bundled hash we
 * applied, a deploy brought in a newer repo version, so it replaces the active config.
 */
import bundledYaml from "../../config/config.yaml";
import type { Env } from "../env";
import { sha256Hex } from "../lib/crypto";
import { parseConfigYaml, type AppConfig } from "./schema";

export interface ActiveConfig {
  config: AppConfig;
  yaml: string;
  version: number;
  updatedBy: string | null;
  updatedAt: number;
  commitUrl: string | null;
}

interface ConfigRow {
  yaml: string;
  version: number;
  repo_hash: string | null;
  updated_by: string | null;
  updated_at: number;
  commit_url: string | null;
}

let cache: { at: number; value: ActiveConfig } | null = null;
const CACHE_MS = 15_000;

export function clearConfigCache(): void {
  cache = null;
}

/** Load the active config, applying a newer bundled repo config if one was deployed. */
export async function getActiveConfig(env: Env): Promise<ActiveConfig> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;

  const bundledHash = await sha256Hex(bundledYaml);
  let row = await env.DB.prepare("SELECT yaml, version, repo_hash, updated_by, updated_at, commit_url FROM config WHERE id = 1").first<ConfigRow>();

  if (!row || row.repo_hash !== bundledHash) {
    const parsed = parseConfigYaml(bundledYaml);
    if (parsed.ok) {
      const now = Date.now();
      const version = (row?.version ?? 0) + 1;
      // Only replace the active config if the bundled text actually differs from it
      // (after a dashboard save + redeploy they are identical; just record the hash).
      if (!row || row.yaml !== bundledYaml) {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO config (id, yaml, version, repo_hash, updated_by, updated_at) VALUES (1, ?1, ?2, ?3, 'repo', ?4)
             ON CONFLICT(id) DO UPDATE SET yaml = ?1, version = ?2, repo_hash = ?3, updated_by = 'repo', updated_at = ?4, commit_sha = NULL, commit_url = NULL`,
          ).bind(bundledYaml, version, bundledHash, now),
          env.DB.prepare("INSERT INTO config_history (yaml, version, source, updated_by, updated_at) VALUES (?1, ?2, 'repo', 'repo', ?3)").bind(bundledYaml, version, now),
        ]);
      } else {
        await env.DB.prepare("UPDATE config SET repo_hash = ?1 WHERE id = 1").bind(bundledHash).run();
      }
      row = await env.DB.prepare("SELECT yaml, version, repo_hash, updated_by, updated_at, commit_url FROM config WHERE id = 1").first<ConfigRow>();
    } else if (!row) {
      throw new Error(`Bundled config/config.yaml is invalid and no saved config exists:\n${parsed.errors.join("\n")}`);
    } else {
      console.error("Bundled config is invalid; keeping active config.", parsed.errors);
    }
  }

  const parsed = parseConfigYaml(row!.yaml);
  if (!parsed.ok) throw new Error(`Active config is invalid:\n${parsed.errors.join("\n")}`);
  const value: ActiveConfig = {
    config: parsed.config,
    yaml: row!.yaml,
    version: row!.version,
    updatedBy: row!.updated_by,
    updatedAt: row!.updated_at,
    commitUrl: row!.commit_url,
  };
  cache = { at: Date.now(), value };
  return value;
}

export async function getConfig(env: Env): Promise<AppConfig> {
  return (await getActiveConfig(env)).config;
}

/**
 * Store a new active config (already validated) and record history.
 * The GitHub commit is done separately by the caller (src/api/config.ts) which then
 * calls `recordConfigCommit`.
 */
export async function saveActiveConfig(env: Env, yaml: string, updatedBy: string): Promise<number> {
  const parsed = parseConfigYaml(yaml);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
  const now = Date.now();
  const cur = await env.DB.prepare("SELECT version FROM config WHERE id = 1").first<{ version: number }>();
  const version = (cur?.version ?? 0) + 1;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO config (id, yaml, version, updated_by, updated_at) VALUES (1, ?1, ?2, ?3, ?4)
       ON CONFLICT(id) DO UPDATE SET yaml = ?1, version = ?2, updated_by = ?3, updated_at = ?4, commit_sha = NULL, commit_url = NULL`,
    ).bind(yaml, version, updatedBy, now),
    env.DB.prepare("INSERT INTO config_history (yaml, version, source, updated_by, updated_at) VALUES (?1, ?2, 'dashboard', ?3, ?4)").bind(yaml, version, updatedBy, now),
  ]);
  clearConfigCache();
  return version;
}

export async function recordConfigCommit(env: Env, version: number, commitSha: string, commitUrl: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE config SET commit_sha = ?1, commit_url = ?2 WHERE id = 1 AND version = ?3").bind(commitSha, commitUrl, version),
    env.DB.prepare("UPDATE config_history SET commit_sha = ?1, commit_url = ?2 WHERE version = ?3 AND source = 'dashboard'").bind(commitSha, commitUrl, version),
  ]);
  clearConfigCache();
}
