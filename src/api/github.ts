/**
 * Commit config/config.yaml to the GitHub repo after a dashboard save.
 * A failure here never loses the save (the config is already active in D1).
 */
import type { Env } from "../env";

export const CONFIG_PATH = "config/config.yaml";

export type CommitResult =
  | { committed: true; sha: string | null; url: string | null }
  | { committed: false; error: string };

/** UTF-8 safe base64 (btoa only handles Latin-1). */
export function utf8ToBase64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function base64ToUtf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const norm = (s: string) => s.replace(/\r\n/g, "\n").replace(/\s+$/, "");

function headers(env: Env): Record<string, string> {
  return {
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
    accept: "application/vnd.github+json",
    "user-agent": "windup-dashboard",
    "x-github-api-version": "2022-11-28",
  };
}

async function ghError(res: Response): Promise<string> {
  let msg = "";
  try {
    msg = ((await res.json()) as { message?: string }).message ?? "";
  } catch {
    /* ignore */
  }
  return `GitHub returned ${res.status}${msg ? `: ${msg}` : ""}`;
}

/**
 * @param baseYaml the config text that was active when the admin started editing
 * @param newYaml  the config text just saved
 * @param _savedBy who saved it. Left out of the commit: the repo is public, so the message
 *                 names no one. Who saved is in the audit log and `config.updated_by`.
 */
export async function commitConfig(
  env: Env,
  baseYaml: string,
  newYaml: string,
  _savedBy: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CommitResult> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return { committed: false, error: "GitHub isn't configured (GITHUB_TOKEN / GITHUB_REPO)." };
  const branch = env.GITHUB_BRANCH || "main";
  const url = `https://api.github.com/repos/${env.GITHUB_REPO}/contents/${CONFIG_PATH}`;
  try {
    const getRes = await fetchImpl(`${url}?ref=${encodeURIComponent(branch)}`, { headers: headers(env) });
    let sha: string | undefined;
    if (getRes.status === 404) {
      sha = undefined; // file doesn't exist yet; create it
    } else if (!getRes.ok) {
      return { committed: false, error: `Couldn't read the repo copy. ${await ghError(getRes)}` };
    } else {
      const file = (await getRes.json()) as { sha: string; content?: string; encoding?: string };
      sha = file.sha;
      const repoYaml = file.content !== undefined ? base64ToUtf8(file.content) : "";
      if (norm(repoYaml) === norm(newYaml)) return { committed: true, sha: null, url: null };
      if (norm(repoYaml) !== norm(baseYaml)) {
        return {
          committed: false,
          error:
            "The repo copy has changes that aren't deployed yet, so it wasn't overwritten. Your settings are saved and active; " +
            "merge them into config/config.yaml by hand (or deploy the repo change and save again).",
        };
      }
    }
    const putRes = await fetchImpl(url, {
      method: "PUT",
      headers: { ...headers(env), "content-type": "application/json" },
      body: JSON.stringify({
        message: "config: update from dashboard",
        content: utf8ToBase64(newYaml),
        ...(sha ? { sha } : {}),
        branch,
        committer: { name: "Windup Dashboard", email: "noreply@team3467.org" },
      }),
    });
    if (!putRes.ok) {
      const conflict = putRes.status === 409 || putRes.status === 422;
      return { committed: false, error: `${conflict ? "The repo file changed while saving. " : ""}${await ghError(putRes)}` };
    }
    const body = (await putRes.json()) as { commit?: { sha?: string; html_url?: string } };
    return { committed: true, sha: body.commit?.sha ?? null, url: body.commit?.html_url ?? null };
  } catch (e) {
    return { committed: false, error: `Couldn't reach GitHub: ${(e as Error).message}` };
  }
}
