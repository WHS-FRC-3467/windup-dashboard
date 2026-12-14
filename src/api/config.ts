/** Settings endpoints (admin): read, validate, preview, save + commit, Slack pickers. */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { requireAdmin, audit } from "../auth/session";
import { getActiveConfig, getConfig, recordConfigCommit, saveActiveConfig } from "../config/load";
import { parseConfigYaml } from "../config/schema";
import { resolveRole, testGroupAccess } from "../auth/roles";
import { previewMatches } from "../jobs/preview";
import { SlackClient } from "../slack/api";
import { ApiError, jsonBody } from "./http";
import { commitConfig } from "./github";
import type { ConfigResponse, ConfigSaveResponse, SlackMeta, StaffSlackSettings, TestDmSettings } from "./types";
import { linkStaffSlack, linkStaffSlackMany, listStaffSlackLinks, staffSlackAccounts, unlinkStaffSlack } from "../auth/staffSlack";
import { getTestRecipient, sendTestDms, setTestRecipient, SLACK_USER_ID } from "../slack/testDm";

export const configRoutes = new Hono<AppEnv>();
// requireAdmin is applied per route: this router is mounted at the /api root.

const YamlBody = z.object({ yaml: z.string().max(200_000) });

configRoutes.get("/config", requireAdmin, async (c) => {
  const active = await getActiveConfig(c.env);
  const hist = await c.env.DB.prepare(
    "SELECT version, source, updated_by, updated_at, commit_url FROM config_history ORDER BY id DESC LIMIT 20",
  ).all<{ version: number; source: string; updated_by: string | null; updated_at: number; commit_url: string | null }>();
  const body: ConfigResponse = {
    yaml: active.yaml,
    version: active.version,
    updatedBy: active.updatedBy,
    updatedAt: active.updatedAt,
    commitUrl: active.commitUrl,
    history: hist.results.map((h) => ({ version: h.version, source: h.source, updatedBy: h.updated_by, updatedAt: h.updated_at, commitUrl: h.commit_url })),
  };
  return c.json(body);
});

// Settings → "Test group access": checks the saved group settings with Google, no cache.
configRoutes.post("/config/groups/test", requireAdmin, async (c) => {
  const { email } = await jsonBody(c, z.object({ email: z.string().trim().email().max(200) }));
  const result = await testGroupAccess(c.env, await getConfig(c.env), email);
  await audit(c.env, c.get("user")!.email, "groups_test", { email: result.email, role: result.role });
  return c.json(result);
});

// Settings → "Slack test messages". The recipient is kept in D1 only (never in the config YAML).
const testDmSettings = async (env: AppEnv["Bindings"]): Promise<TestDmSettings> => ({ recipient: await getTestRecipient(env) });

configRoutes.get("/config/test-dm", requireAdmin, async (c) => c.json(await testDmSettings(c.env)));

configRoutes.put("/config/test-dm", requireAdmin, async (c) => {
  const { userId } = await jsonBody(c, z.object({ userId: z.string().trim().toUpperCase().regex(SLACK_USER_ID, "That isn't a Slack member id (it looks like U012AB3CD).").nullable() }));
  await setTestRecipient(c.env, userId, c.get("user")!.email);
  // The id itself stays out of the audit log's detail: it is private.
  await audit(c.env, c.get("user")!.email, "test_dm_recipient", { set: userId !== null });
  return c.json(await testDmSettings(c.env));
});

configRoutes.post("/config/test-dm", requireAdmin, async (c) => {
  const result = await sendTestDms(c.env);
  await audit(c.env, c.get("user")!.email, "test_dm_send", { ok: result.ok, queued: result.queued, ...(result.error ? { error: result.error } : {}) });
  return c.json(result);
});

configRoutes.post("/config/validate", requireAdmin, async (c) => {
  const { yaml } = await jsonBody(c, YamlBody);
  const r = parseConfigYaml(yaml);
  return c.json(r.ok ? { ok: true, errors: [] } : { ok: false, errors: r.errors });
});

configRoutes.post("/config/preview", requireAdmin, async (c) => {
  const { yaml } = await jsonBody(c, YamlBody);
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new ApiError(400, "invalid_config", "The settings have errors.", { errors: r.errors });
  try {
    const items = await previewMatches(c.env, r.config);
    return c.json({ items });
  } catch (e) {
    throw new ApiError(502, "preview_failed", `Couldn't read the calendar: ${(e as Error).message}`);
  }
});

configRoutes.post("/config", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const { yaml, baseVersion } = await jsonBody(c, YamlBody.extend({ baseVersion: z.number().int() }));
  const parsed = parseConfigYaml(yaml);
  if (!parsed.ok) throw new ApiError(400, "invalid_config", "The settings have errors.", { errors: parsed.errors });
  if ((await resolveRole(c.env, parsed.config, user.email)) !== "admin") {
    throw new ApiError(400, "invalid_config", `Saving this would remove your own admin access (${user.email}). Keep yourself in access.admins or an admin group.`, {
      errors: [`access.admins: must include ${user.email}`],
    });
  }

  // Read straight from D1 (not the per-isolate cache) for the conflict check.
  await getActiveConfig(c.env); // applies a newly deployed repo config first, if any
  const cur = await c.env.DB.prepare("SELECT yaml, version FROM config WHERE id = 1").first<{ yaml: string; version: number }>();
  if (!cur || cur.version !== baseVersion) {
    throw new ApiError(409, "conflict", "Someone else saved first; reload to see their changes, then make yours again.", {
      currentVersion: cur?.version ?? null,
    });
  }

  // People lists (emails) go to the private store; only the rest is stored and committed.
  // The write re-checks the version, so two admins saving at the same moment can't both win.
  const saved = await saveActiveConfig(c.env, yaml, user.email, { baseVersion });
  if ("conflict" in saved) {
    throw new ApiError(409, "conflict", "Someone else saved first; reload to see their changes, then make yours again.", { currentVersion: saved.currentVersion });
  }
  const { version, publicYaml } = saved;
  await audit(c.env, user.email, "config_save", { version, baseVersion });

  const commit = await commitConfig(c.env, cur.yaml, publicYaml, user.email);
  let res: ConfigSaveResponse;
  if (commit.committed) {
    if (commit.sha && commit.url) await recordConfigCommit(c.env, version, commit.sha, commit.url);
    res = { saved: true, version, committed: true, commitUrl: commit.url };
  } else {
    await audit(c.env, user.email, "config_commit_failed", { version, error: commit.error });
    res = { saved: true, version, committed: false, commitError: commit.error };
  }
  return c.json(res);
});

configRoutes.get("/slack/meta", requireAdmin, async (c) => {
  const out: SlackMeta = { channels: [], usergroups: [] };
  const warnings: string[] = [];
  const slack = SlackClient.fromEnv(c.env);
  try {
    out.channels = (await slack.conversationsList()).map((ch) => ({ id: ch.id, name: ch.name, isPrivate: !!ch.is_private }));
    out.channels.sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) {
    warnings.push(`Couldn't list Slack channels (${(e as Error).message}).`);
  }
  const ug = await c.env.DB.prepare("SELECT id, handle, name FROM usergroups ORDER BY handle").all<{ id: string; handle: string | null; name: string | null }>();
  if (ug.results.length) {
    out.usergroups = ug.results.map((g) => ({ id: g.id, handle: g.handle ?? g.id, name: g.name ?? g.handle ?? g.id }));
  } else {
    try {
      out.usergroups = (await slack.usergroupsList()).usergroups.map((g) => ({ id: g.id, handle: g.handle, name: g.name }));
    } catch (e) {
      warnings.push(`Couldn't list Slack user groups (${(e as Error).message}).`);
    }
  }
  if (warnings.length) out.warning = warnings.join(" ");
  return c.json(out);
});

// Settings → Dashboard access → "Staff Slack accounts": which Slack account each mentor/admin gets
// DMs at (src/auth/staffSlack.ts). Kept in D1 only, like the access lists.

/**
 * Staff the dashboard knows: the admin and mentor lists, everyone with a link, and people signed in
 * with Google in the last 14 days (members of an access group aren't listed anywhere else). Two or
 * three D1 queries; never calls Google.
 */
async function staffSlackSettings(env: AppEnv["Bindings"]): Promise<StaffSlackSettings> {
  const cfg = await getConfig(env);
  const links = await listStaffSlackLinks(env);
  const sessions = await env.DB.prepare("SELECT DISTINCT lower(subject) AS email FROM sessions WHERE kind = 'google' AND expires_at > ?1 LIMIT 300")
    .bind(Date.now())
    .all<{ email: string }>();
  const emails = [
    ...new Set(
      [...cfg.access.admins, ...cfg.access.viewers, ...links.map((l) => l.email), ...sessions.results.map((r) => r.email)]
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes("@")),
    ),
  ].sort();
  const accounts = await staffSlackAccounts(env, emails);
  const linkOf = new Map(links.map((l) => [l.email, l]));
  return {
    staff: emails.map((email) => ({
      email,
      slack: accounts.get(email) ?? null,
      linkedBy: linkOf.get(email)?.linked_by ?? null,
      linkedAt: linkOf.get(email)?.linked_at ?? null,
    })),
  };
}

configRoutes.get("/config/staff-slack", requireAdmin, async (c) => c.json(await staffSlackSettings(c.env)));

configRoutes.put("/config/staff-slack", requireAdmin, async (c) => {
  const { email, userId } = await jsonBody(
    c,
    z.object({
      email: z.string().trim().toLowerCase().email().max(200),
      userId: z.string().trim().toUpperCase().regex(SLACK_USER_ID, "That isn't a Slack member id (it looks like U012AB3CD).").nullable(),
    }),
  );
  const admin = c.get("user")!.email;
  if (userId) {
    const { replaced } = await linkStaffSlack(c.env, email, userId, "admin", admin);
    await audit(c.env, admin, "staff_slack_link", { method: "admin", email, movedFromOther: replaced !== null });
  } else if (await unlinkStaffSlack(c.env, email)) {
    await audit(c.env, admin, "staff_slack_unlink", { by: "admin", email });
  }
  return c.json(await staffSlackSettings(c.env));
});

/**
 * Bulk links (Settings → Staff Slack accounts → "Link many"): one "email, member id" per line, all
 * set as admin links in one D1 batch. Lines that don't parse are returned, not saved.
 */
configRoutes.post("/config/staff-slack/bulk", requireAdmin, async (c) => {
  const { text } = await jsonBody(c, z.object({ text: z.string().max(50_000) }));
  const admin = c.get("user")!.email;
  const good: { email: string; userId: string }[] = [];
  const bad: string[] = [];
  const emailOk = z.string().email();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/[\s,;\t]+/).filter(Boolean);
    const email = parts.find((p) => p.includes("@"))?.toLowerCase();
    const userId = parts.find((p) => SLACK_USER_ID.test(p.toUpperCase()))?.toUpperCase();
    if (email && userId && emailOk.safeParse(email).success) good.push({ email, userId });
    else bad.push(line.slice(0, 200));
  }
  if (good.length > 200) throw new ApiError(400, "too_many", "Link at most 200 people at a time.");
  await linkStaffSlackMany(c.env, good, admin);
  if (good.length) await audit(c.env, admin, "staff_slack_link_bulk", { count: good.length });
  return c.json({ ...(await staffSlackSettings(c.env)), linked: good.length, skipped: bad });
});
