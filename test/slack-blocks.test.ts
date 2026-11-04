import { describe, it, expect } from "vitest";
import { buildEventBlocks, formatNameList, plainDescription, type EventRenderInput } from "../src/slack/blocks";
import { verifySlackSignature } from "../src/slack/verify";
import { hmacHex } from "../src/lib/crypto";

const START = Date.UTC(2026, 10, 11, 23, 0); // Wed Nov 11 2026, 6:00 PM New York
const base = (over: Partial<EventRenderInput> = {}, ev: Partial<EventRenderInput["event"]> = {}): EventRenderInput => ({
  event: {
    id: "ev1",
    title: "Team meeting",
    description: "<p>Bring <b>safety glasses</b> &amp; laptops</p><br>See you",
    location: "Shop",
    start_at: START,
    end_at: START + 2 * 3_600_000,
    all_day: 0,
    html_link: "https://calendar.google.com/event?eid=abc",
    status: "scheduled",
    change_note: null,
    ...ev,
  },
  timezone: "America/New_York",
  typeName: "Team meeting",
  attending: ["U1", "U2"],
  notAttending: ["U3"],
  noResponse: 4,
  locked: false,
  slipDeadline: null,
  ...over,
});

const json = (x: unknown) => JSON.stringify(x);
const actions = (blocks: any[]) => blocks.filter((b) => b.type === "actions");

describe("buildEventBlocks", () => {
  it("renders details, buttons, names and no-response count", () => {
    const { text, blocks } = buildEventBlocks(base());
    expect(blocks[0]).toMatchObject({ type: "header", text: { text: "Team meeting" } });
    const s = json(blocks);
    expect(s).toContain("Wed, Nov 11 · 6:00 – 8:00 PM");
    expect(s).toContain("*Where:* Shop");
    expect(s).toContain("View in Google Calendar");
    expect(s).toContain("Bring safety glasses &amp; laptops");
    expect(s).not.toContain("<b>");
    expect(s).toContain("✅ *Attending (2):* <@U1>, <@U2>");
    expect(s).toContain("🚫 *Not attending (1):* <@U3>");
    expect(s).toContain("⏳ No response yet: 4");
    const [a] = actions(blocks);
    expect(a.elements.map((e: any) => [e.action_id, e.value, e.style])).toEqual([
      ["rsvp_attend", "ev1", "primary"],
      ["rsvp_decline", "ev1", "danger"],
    ]);
    expect(text).toContain("Team meeting");
    expect(text).toContain("Nov 11");
  });

  it("truncates long name lists with +N more under the 3000-char limit", () => {
    const ids = Array.from({ length: 400 }, (_, i) => `U${String(i).padStart(10, "0")}`);
    const { blocks } = buildEventBlocks(base({ attending: ids }));
    const sec = blocks.find((b: any) => b.text?.text?.includes("Attending (400)")) as any;
    expect(sec.text.text.length).toBeLessThanOrEqual(3000);
    expect(sec.text.text).toMatch(/, \+\d+ more$/);
    const shown = (sec.text.text.match(/<@U/g) ?? []).length;
    expect(sec.text.text).toContain(`+${400 - shown} more`);
    expect(formatNameList("x", [], 3000)).toContain("(0)");
  });

  it("replaces buttons with a closed note when locked", () => {
    const { blocks } = buildEventBlocks(base({ locked: true }));
    expect(actions(blocks)).toHaveLength(0);
    expect(json(blocks)).toContain("🔒 Responses closed");
  });

  it("renders cancelled events struck through without buttons", () => {
    const { text, blocks } = buildEventBlocks(base({}, { status: "cancelled", change_note: "Time changed" }));
    expect(blocks[0]).toMatchObject({ type: "header", text: { text: "❌ CANCELLED: Team meeting" } });
    expect(actions(blocks)).toHaveLength(0);
    expect(json(blocks)).toContain("~📅 *When:*");
    expect(json(blocks)).not.toContain("Updated");
    expect(text).toMatch(/^CANCELLED/);
  });

  it("shows change note and slip deadline", () => {
    const { blocks } = buildEventBlocks(base({ slipDeadline: START - 7 * 86_400_000 }, { change_note: "Time changed" }));
    const s = json(blocks);
    expect(s).toContain("⚠️ *Updated:* Time changed");
    expect(s).toContain("📝 *Permission slip required* — due Wed, Nov 4");
  });

  it("limits the description excerpt to 300 chars", () => {
    const { blocks } = buildEventBlocks(base({}, { description: "x".repeat(1000) }));
    const sec = blocks.find((b: any) => b.text?.text?.startsWith("xxx")) as any;
    expect(Array.from(sec.text.text).length).toBeLessThanOrEqual(300);
    expect(sec.text.text.endsWith("…")).toBe(true);
  });

  it("strips HTML from Google descriptions", () => {
    expect(plainDescription('<a href="https://x">Link</a><br/>Line 2&nbsp;ok')).toBe("Link\nLine 2 ok");
  });
});

describe("verifySlackSignature", () => {
  const secret = "s3cret";
  const body = "payload=%7B%7D";
  it("accepts a valid signature", async () => {
    const ts = "1700000000";
    const sig = `v0=${await hmacHex(secret, `v0:${ts}:${body}`)}`;
    expect(await verifySlackSignature(secret, ts, sig, body, 1700000010)).toBe(true);
  });
  it("rejects a bad signature", async () => {
    const ts = "1700000000";
    const sig = `v0=${await hmacHex("other", `v0:${ts}:${body}`)}`;
    expect(await verifySlackSignature(secret, ts, sig, body, 1700000010)).toBe(false);
    expect(await verifySlackSignature(secret, ts, null, body, 1700000010)).toBe(false);
  });
  it("rejects stale timestamps", async () => {
    const ts = "1700000000";
    const sig = `v0=${await hmacHex(secret, `v0:${ts}:${body}`)}`;
    expect(await verifySlackSignature(secret, ts, sig, body, 1700000000 + 301)).toBe(false);
  });
});

describe("toPanelMessage", () => {
  const msg = {
    text: "Team meeting",
    blocks: [
      { type: "header", text: { type: "plain_text", text: "🔧 Team meeting" } },
      { type: "section", text: { type: "mrkdwn", text: "📅 *When:* now" } },
      { type: "actions", elements: [] },
    ],
  };

  it("keeps the header on top and puts the rest in a gold attachment", async () => {
    const { toPanelMessage, PANEL_COLOR } = await import("../src/slack/blocks");
    const p = toPanelMessage(msg);
    expect(p.blocks).toEqual([msg.blocks[0]]);
    expect(p.attachments).toEqual([{ color: PANEL_COLOR, fallback: "Team meeting", blocks: msg.blocks.slice(1) }]);
    expect(PANEL_COLOR).toBe("#FFC000");
  });

  it("uses red for cancelled events", async () => {
    const { toPanelMessage, PANEL_COLOR_CANCELLED } = await import("../src/slack/blocks");
    expect(toPanelMessage(msg, { cancelled: true }).attachments[0].color).toBe(PANEL_COLOR_CANCELLED);
  });

  it("shows the type emoji before the title", async () => {
    const { buildEventBlocks } = await import("../src/slack/blocks");
    const now = Date.now();
    const out = buildEventBlocks({
      event: { id: "e", title: "Team Meeting - WHS", description: null, location: null, start_at: now, end_at: now + 3_600_000, all_day: 0, html_link: null, status: "scheduled", change_note: null },
      timezone: "America/New_York",
      typeName: "Team meeting",
      emoji: "🔧",
      attending: [],
      notAttending: [],
      noResponse: 0,
      locked: false,
      slipDeadline: null,
    });
    expect((out.blocks[0] as any).text.text).toBe("🔧 Team Meeting - WHS");
  });
});
