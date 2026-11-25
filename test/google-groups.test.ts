/** Admin SDK group membership lookups (src/google/groups.ts). */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { groupMembersRead: "https://www.googleapis.com/auth/admin.directory.group.member.readonly" },
  googleFetch: vi.fn(),
}));

import { googleFetch } from "../src/google/auth";
import { isGroupMember } from "../src/google/groups";

const gf = vi.mocked(googleFetch);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const env = {} as any;

beforeEach(() => gf.mockReset());

describe("isGroupMember", () => {
  it("asks hasMember as the delegated admin", async () => {
    gf.mockResolvedValueOnce(json({ isMember: true }));
    expect(await isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "a@team3467.org")).toBe(true);
    const [, scopes, url, , opts] = gf.mock.calls[0];
    expect(scopes).toEqual(["https://www.googleapis.com/auth/admin.directory.group.member.readonly"]);
    expect(url).toBe("https://admin.googleapis.com/admin/directory/v1/groups/mentors%40team3467.org/hasMember/a%40team3467.org");
    expect(opts).toEqual({ subject: "it@team3467.org" });
    gf.mockResolvedValueOnce(json({ isMember: false }));
    expect(await isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "b@team3467.org")).toBe(false);
  });

  it("falls back to members.get for outside addresses", async () => {
    gf.mockResolvedValueOnce(json({ error: { message: "Invalid Input: memberKey" } }, 400)).mockResolvedValueOnce(json({ email: "p@gmail.com", status: "ACTIVE" }));
    expect(await isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "p@gmail.com")).toBe(true);
    expect(gf.mock.calls[1][2]).toBe("https://admin.googleapis.com/admin/directory/v1/groups/mentors%40team3467.org/members/p%40gmail.com");

    gf.mockResolvedValueOnce(json({}, 400)).mockResolvedValueOnce(json({ error: { message: "Resource Not Found: memberKey" } }, 404));
    expect(await isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "q@gmail.com")).toBe(false);

    gf.mockResolvedValueOnce(json({}, 400)).mockResolvedValueOnce(json({ status: "SUSPENDED" }));
    expect(await isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "s@gmail.com")).toBe(false);
  });

  it("throws when Google can't answer", async () => {
    gf.mockResolvedValueOnce(json({ error: "unauthorized_client" }, 403));
    await expect(isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "a@team3467.org")).rejects.toThrow(/403/);
    gf.mockResolvedValueOnce(json({}, 404)).mockResolvedValueOnce(json({}, 500));
    await expect(isGroupMember(env, "it@team3467.org", "mentors@team3467.org", "a@team3467.org")).rejects.toThrow(/500/);
  });
});
