/**
 * Runtime config loading.
 *
 * Source of truth at runtime is the `config` table in D1 (so dashboard saves apply
 * immediately). The repo copy (config/config.yaml) is bundled into the Worker at
 * deploy time. If the bundled file's hash differs from the last bundled hash we
 * applied, a deploy brought in a newer repo version, so it replaces the active config.
 *
 * People lists (access.admins, access.viewers, access.admin_groups, access.mentor_groups,
 * transport.coordinators) and access.groups_act_as are email addresses,
 * so they are stored apart in the private `private_people` table and never in the `config`
 * row or the committed YAML (see src/config/people.ts).
 */
import bundledYaml from "../../config/config.yaml";
import type { Env } from "../env";
import { sha256Hex } from "../lib/crypto";
import { emptyPeople, mergePeople, peopleInYaml, withPeople, withoutPeople, type People } from "./people";
import { parseConfigYaml, type AppConfig } from "./schema";

export interface ActiveConfig {
  config: AppConfig;
  /** The active YAML with the private people lists merged in (what the Settings page edits). */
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

  // First run with the private store: copy the lists from the active config before a
  // newer bundled config (without them) replaces it, so nobody loses access.
  let people = await getPrivatePeople(env);
  if (!people) {
    people = row ? peopleInYaml(row.yaml) : emptyPeople();
    await env.DB.prepare("INSERT OR IGNORE INTO private_people (id, people, updated_by, updated_at) VALUES (1, ?1, 'migration', ?2)")
      .bind(JSON.stringify(people), Date.now())
      .run();
  }

  if (!row || row.repo_hash !== bundledHash) {
    // A private value that so far lives only in the active YAML (saved before it became
    // private) moves to the private store before the bundled config replaces that YAML.
    if (row) {
      const kept = mergePeople(people, peopleInYaml(row.yaml));
      if (JSON.stringify(kept) !== JSON.stringify(people)) {
        await env.DB.prepare(
          `INSERT INTO private_people (id, people, updated_by, updated_at) VALUES (1, ?1, 'migration', ?2)
           ON CONFLICT(id) DO UPDATE SET people = ?1, updated_by = 'migration', updated_at = ?2`,
        )
          .bind(JSON.stringify(kept), Date.now())
          .run();
        people = kept;
      }
    }
    const parsed = parseConfigYaml(bundledYaml);
    if (parsed.ok) {
      const now = Date.now();
      const version = (row?.version ?? 0) + 1;
      // Only replace the active config if the bundled text actually differs from it
      // (after a dashboard save + redeploy they are identical; just record the hash).
      // A bundle that is an earlier dashboard save is behind the active config, not ahead of
      // it: an admin saved twice and the first save's deploy landed before the second's. Keep
      // the newer save (its own deploy brings a bundle that matches) and record the hash.
      if (row && row.yaml !== bundledYaml && (await bundleIsEarlierSave(env, row, bundledYaml, now))) {
        await env.DB.prepare("UPDATE config SET repo_hash = ?1 WHERE id = 1").bind(bundledHash).run();
      } else if (!row || row.yaml !== bundledYaml) {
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

  // Lists written in the YAML itself (a fresh install's first admin) count too.
  const inYaml = peopleInYaml(row!.yaml);
  const merged = mergePeople(inYaml, people);
  const yaml = JSON.stringify(merged) === JSON.stringify(inYaml) ? row!.yaml : withPeople(row!.yaml, merged);
  const parsed = parseConfigYaml(yaml);
  if (!parsed.ok) throw new Error(`Active config is invalid:\n${parsed.errors.join("\n")}`);
  const value: ActiveConfig = {
    config: parsed.config,
    yaml,
    version: row!.version,
    updatedBy: row!.updated_by,
    updatedAt: row!.updated_at,
    commitUrl: row!.commit_url,
  };
  cache = { at: Date.now(), value };
  return value;
}

/** How long after a dashboard save an older bundle is taken to be that save's predecessor still deploying. */
const SAVE_DEPLOY_WINDOW_MS = 30 * 60_000;

/**
 * True if the bundled YAML is a dashboard save older than the active one, and the active one was
 * saved from the dashboard recently enough that its own deploy can still be on the way. Outside
 * that window an older text in the repo is someone reverting the file on purpose, and it wins.
 */
async function bundleIsEarlierSave(env: Env, row: ConfigRow, bundled: string, now: number): Promise<boolean> {
  if (row.updated_by === "repo" || now - row.updated_at > SAVE_DEPLOY_WINDOW_MS) return false;
  const earlier = await env.DB.prepare("SELECT 1 AS x FROM config_history WHERE source = 'dashboard' AND version < ?1 AND yaml = ?2 LIMIT 1")
    .bind(row.version, bundled)
    .first();
  return !!earlier;
}

export async function getConfig(env: Env): Promise<AppConfig> {
  return (await getActiveConfig(env)).config;
}

/** The private people lists, or null if the store hasn't been filled yet. */
export async function getPrivatePeople(env: Env): Promise<People | null> {
  const row = await env.DB.prepare("SELECT people FROM private_people WHERE id = 1").first<{ people: string }>();
  if (!row) return null;
  return mergePeople(emptyPeople(), { ...emptyPeople(), ...(JSON.parse(row.people) as Partial<People>) });
}

/**
 * Store a new active config and record history. `yaml` is the full text from the Settings
 * page, people lists included: the lists go to `private_people`, and the rest (with the
 * lists emptied) is stored and returned as `publicYaml`, the text to commit.
 * The GitHub commit is done separately by the caller (src/api/config.ts) which then
 * calls `recordConfigCommit`.
 */
export type ConfigSaved = { version: number; publicYaml: string };
export type ConfigConflict = { conflict: true; currentVersion: number | null };
export async function saveActiveConfig(env: Env, yaml: string, updatedBy: string): Promise<ConfigSaved>;
/** With `baseVersion` (the version the editor loaded), the save is refused if another save got in first. */
export async function saveActiveConfig(env: Env, yaml: string, updatedBy: string, opts: { baseVersion: number }): Promise<ConfigSaved | ConfigConflict>;
export async function saveActiveConfig(env: Env, yaml: string, updatedBy: string, opts: { baseVersion?: number } = {}): Promise<ConfigSaved | ConfigConflict> {
  const parsed = parseConfigYaml(yaml);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
  const people = peopleInYaml(yaml);
  const publicYaml = withoutPeople(yaml);
  const now = Date.now();
  const cur = await env.DB.prepare("SELECT version FROM config WHERE id = 1").first<{ version: number }>();
  const base = opts.baseVersion;
  if (base !== undefined && cur?.version !== base) return { conflict: true, currentVersion: cur?.version ?? null };
  const version = (cur?.version ?? 0) + 1;
  // With a base version the write itself checks it, so two admins saving at the same moment
  // can't both win: the second UPDATE matches no row, and the history and people statements
  // (which only run for the save that owns the row) do nothing.
  const mine = "EXISTS (SELECT 1 FROM config WHERE id = 1 AND version = ?2 AND updated_by = ?3 AND updated_at = ?4 AND yaml = ?1)";
  const res = await env.DB.batch([
    base === undefined
      ? env.DB.prepare(
          `INSERT INTO config (id, yaml, version, updated_by, updated_at) VALUES (1, ?1, ?2, ?3, ?4)
           ON CONFLICT(id) DO UPDATE SET yaml = ?1, version = ?2, updated_by = ?3, updated_at = ?4, commit_sha = NULL, commit_url = NULL`,
        ).bind(publicYaml, version, updatedBy, now)
      : env.DB.prepare("UPDATE config SET yaml = ?1, version = ?2, updated_by = ?3, updated_at = ?4, commit_sha = NULL, commit_url = NULL WHERE id = 1 AND version = ?5").bind(
          publicYaml,
          version,
          updatedBy,
          now,
          base,
        ),
    env.DB.prepare(`INSERT INTO config_history (yaml, version, source, updated_by, updated_at) SELECT ?1, ?2, 'dashboard', ?3, ?4 WHERE ${mine}`).bind(publicYaml, version, updatedBy, now),
    env.DB.prepare(
      `INSERT INTO private_people (id, people, updated_by, updated_at) SELECT 1, ?5, ?3, ?4 WHERE ${mine}
       ON CONFLICT(id) DO UPDATE SET people = ?5, updated_by = ?3, updated_at = ?4`,
    ).bind(publicYaml, version, updatedBy, now, JSON.stringify(people)),
  ]);
  clearConfigCache();
  if (base !== undefined && !res[0]?.meta?.changes) {
    const latest = await env.DB.prepare("SELECT version FROM config WHERE id = 1").first<{ version: number }>();
    return { conflict: true, currentVersion: latest?.version ?? null };
  }
  return { version, publicYaml };
}

export async function recordConfigCommit(env: Env, version: number, commitSha: string, commitUrl: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE config SET commit_sha = ?1, commit_url = ?2 WHERE id = 1 AND version = ?3").bind(commitSha, commitUrl, version),
    env.DB.prepare("UPDATE config_history SET commit_sha = ?1, commit_url = ?2 WHERE version = ?3 AND source = 'dashboard'").bind(commitSha, commitUrl, version),
  ]);
  clearConfigCache();
}
