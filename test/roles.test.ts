/** Dashboard roles from Google Workspace groups (src/auth/roles.ts, src/google/groups.ts). */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

vi.mock("../src/google/groups", () => ({ isGroupMember: vi.fn(), checkGroupMember: vi.fn() }));

import { checkGroupMember, isGroupMember } from "../src/google/groups";
import { GROUP_CACHE_MS, knownGroupMembers, resolveRole, testGroupAccess } from "../src/auth/roles";
import { parseConfigYaml } from "../src/config/schema";
import { hubRoutes } from "../src/api/hub";
import { configRoutes } from "../src/api/config";
import { jsonErrorHandler } from "../src/api/http";
import type { AppEnv } from "../src/env";

const ACT_AS = "it-admin@team3467.org";
const GROUPS_YAML = `${TEST_CONFIG_YAML.replace(
  "access:",
  `access:\n  admin_groups: [leads@team3467.org]\n  mentor_groups: [mentors@team3467.org, parents@team3467.org]\n  groups_act_as: ${ACT_AS}`,
)}`;

function cfgOf(yaml: string) {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const groups: Record<string, string[]> = {
  "leads@team3467.org": ["lead@team3467.org", "viewer@team3467.org"],
  "mentors@team3467.org": ["mentor@team3467.org"],
  "parents@team3467.org": ["parent@gmail.com"],
};
const member = vi.mocked(isGroupMember);
const check = vi.mocked(checkGroupMember);

let env: any;
beforeEach(() => {
  env = makeEnv();
  member.mockReset().mockImplementation(async (_env, _actAs, g, e) => (groups[g] ?? []).includes(e));
  check.mockReset().mockImplementation(async (_env, _actAs, g, e) => ({ isMember: (groups[g] ?? []).includes(e), groupNotFound: !(g in groups) }));
});

describe("Test group access", () => {
  it("reports each group, the resulting role, and remembers the answers", async () => {
    const cfg = cfgOf(GROUPS_YAML);
    const r = await testGroupAccess(env, cfg, "Mentor@Team3467.org");
    expect(r).toMatchObject({ email: "mentor@team3467.org", actAs: ACT_AS, listed: null, role: "mentor" });
    expect(r.groups.map((g) => [g.group, g.grants, g.status])).toEqual([
      ["leads@team3467.org", "admin", "not_member"],
      ["mentors@team3467.org", "mentor", "member"],
      ["parents@team3467.org", "mentor", "not_member"],
    ]);
    // The answers were cached, so sign-in doesn't ask Google again.
    expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor");
    expect(member).not.toHaveBeenCalled();
  });

  it("explains Google's errors and unknown groups", async () => {
    const cfg = cfgOf(GROUPS_YAML.replace("parents@team3467.org", "nope@team3467.org"));
    check.mockImplementation(async (_env, _actAs, g) => {
      if (g === "leads@team3467.org") throw new Error('Google token error 401: {"error":"unauthorized_client"}');
      if (g === "mentors@team3467.org") throw new Error("Admin SDK hasMember(mentors@team3467.org) failed 403: Not Authorized to access this resource/api");
      return { isMember: false, groupNotFound: true };
    });
    const r = await testGroupAccess(env, cfg, "someone@team3467.org");
    expect(r.role).toBeNull();
    const [leads, mentors, nope] = r.groups;
    expect(leads).toMatchObject({ status: "error", hint: expect.stringContaining("admin.directory.group.member.readonly") });
    expect(leads.error).toMatch(/unauthorized_client/);
    expect(mentors).toMatchObject({ status: "error", hint: expect.stringContaining(`${ACT_AS} isn't allowed`) });
    expect(nope).toMatchObject({ status: "group_not_found" });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM group_member_cache").first("n")).toBe(0); // errors aren't cached
  });

  it("is admin-only", async () => {
    await seedConfig(env, GROUPS_YAML);
    const app = new Hono<AppEnv>();
    app.onError(jsonErrorHandler);
    app.route("/api", configRoutes);
    const as = async (email: string) => {
      const id = `s_${email}`;
      await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'T', 0, ?3)").bind(id, email, Date.now() + 86_400_000).run();
      return `att_dash=${id}`;
    };
    const post = async (cookie: string, body: unknown) =>
      app.request("https://ww.test/api/config/groups/test", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) }, env);
    expect((await post(await as("mentor@team3467.org"), { email: "mentor@team3467.org" })).status).toBe(403); // a mentor (by group)
    expect((await post(await as("stranger@team3467.org"), { email: "mentor@team3467.org" })).status).toBe(403);
    const admin = await as(cfgOf(GROUPS_YAML).access.admins[0]);
    expect((await post(admin, { email: "not an email" })).status).toBe(400);
    const res = await post(admin, { email: "mentor@team3467.org" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ role: "mentor" });
    expect(await env.DB.prepare("SELECT action FROM audit_log WHERE action = 'groups_test'").first("action")).toBe("groups_test");
  });
});

describe("config", () => {
  it("parses group lists and needs an account to read them as", () => {
    const cfg = cfgOf(GROUPS_YAML);
    expect(cfg.access.admin_groups).toEqual(["leads@team3467.org"]);
    expect(cfg.access.groups_act_as).toBe(ACT_AS);
    const noActAs = parseConfigYaml(GROUPS_YAML.replace(`  groups_act_as: ${ACT_AS}\n`, ""));
    expect(noActAs.ok).toBe(false);
    if (!noActAs.ok) expect(noActAs.errors.join()).toMatch(/groups_act_as/);
    // calendar_edits.act_as is used when groups_act_as is left out.
    expect(parseConfigYaml(`${GROUPS_YAML.replace(`  groups_act_as: ${ACT_AS}\n`, "")}\ncalendar_edits:\n  act_as: ${ACT_AS}\n`).ok).toBe(true);
  });

  it("lets transport coordinators come from a group", () => {
    expect(parseConfigYaml(`${GROUPS_YAML}\ntransport:\n  coordinators: [mentor@team3467.org]\n`).ok).toBe(true);
  });
});

describe("resolveRole", () => {
  it("combines lists and groups; admin wins", async () => {
    const cfg = cfgOf(GROUPS_YAML);
    expect(await resolveRole(env, cfg, "admin@team3467.org")).toBe("admin"); // listed admin: no group call
    expect(member).not.toHaveBeenCalled();
    expect(await resolveRole(env, cfg, "Lead@Team3467.org")).toBe("admin");
    expect(await resolveRole(env, cfg, "viewer@team3467.org")).toBe("admin"); // listed mentor, but in an admin group
    expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor");
    expect(await resolveRole(env, cfg, "parent@gmail.com")).toBe("mentor");
    expect(await resolveRole(env, cfg, "stranger@gmail.com")).toBeNull();
    expect(member).toHaveBeenCalledWith(env, ACT_AS, "leads@team3467.org", "lead@team3467.org");
  });

  it("caches answers for 15 minutes", async () => {
    const cfg = cfgOf(GROUPS_YAML);
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 25, 12) });
    try {
      expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor");
      const calls = member.mock.calls.length;
      groups["mentors@team3467.org"] = [];
      expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor"); // cached
      expect(member.mock.calls.length).toBe(calls);
      expect(await knownGroupMembers(env, cfg)).toEqual(["mentor@team3467.org"]);
      vi.setSystemTime(Date.now() + GROUP_CACHE_MS + 1);
      expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBeNull(); // removed from the group
    } finally {
      groups["mentors@team3467.org"] = ["mentor@team3467.org"];
      vi.useRealTimers();
    }
  });

  it("uses the last answer when Google fails, and denies when there is none", async () => {
    const cfg = cfgOf(GROUPS_YAML);
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 25, 12) });
    try {
      expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor");
      vi.setSystemTime(Date.now() + GROUP_CACHE_MS + 1);
      member.mockRejectedValue(new Error("unauthorized_client"));
      expect(await resolveRole(env, cfg, "mentor@team3467.org")).toBe("mentor");
      expect(await resolveRole(env, cfg, "parent@gmail.com")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sign-in", () => {
  const app = new Hono<AppEnv>().route("/api", hubRoutes);
  it("a group member gets the dashboard with that role", async () => {
    await seedConfig(env, GROUPS_YAML);
    await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES ('s1', 'google', 'mentor@team3467.org', 'Max', 0, ?1)")
      .bind(Date.now() + 86_400_000)
      .run();
    const r = await app.request("https://ww.test/api/me", { headers: { cookie: "att_dash=s1" } }, env);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ kind: "staff", role: "mentor", email: "mentor@team3467.org" });
  });
});
