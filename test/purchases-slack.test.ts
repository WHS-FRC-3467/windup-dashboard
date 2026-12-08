/** Windup Purchases in Slack: /purchase, the shortcut, part/tag typeahead and the request modal. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { slackRoutes } from "../src/slack/routes";
import { slackCommandHandler, slackOptionsHandler, slackShortcutHandler } from "../src/apps/index";
import { hmacHex } from "../src/lib/crypto";
import { getConfig } from "../src/config/load";
import {
  ACTION_ADD,
  ACTION_PART,
  ACTION_PRIORITY,
  ACTION_QTY,
  ACTION_REASON,
  ACTION_TAGS,
  ACTION_VARIANT,
  ACTION_VENDOR,
  hitText,
  OPTIONS_DEADLINE_MS,
  SEARCH_MARK_MS,
  searchMarkCount,
  STILL_SEARCHING,
  STOCK_KEY,
  readState,
  requestModal,
  VIEW_REQUEST,
  type ModalState,
} from "../src/apps/purchases/slack";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "purchases", name), "utf8");
const json = (b: unknown, status = 200) => new Response(typeof b === "string" ? b : JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const ENABLED_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
`;

interface SlackCall {
  method: string;
  body: any;
}

function fakeWorld() {
  const slack: SlackCall[] = [];
  const vendor: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.startsWith("https://slack.com/api/")) {
        const method = url.slice("https://slack.com/api/".length);
        slack.push({ method, body: body ? JSON.parse(body) : {} });
        return json({ ok: true, view: { id: "V1" } });
      }
      vendor.push(url);
      if (url.startsWith("https://wcproducts.com/search/suggest.json")) return json(fixture("wcp-suggest.json"));
      if (url.startsWith("https://andymark.com/api/") && url.endsWith("/graphql.json")) return json(fixture("am-product.json"));
      return new Response("not found", { status: 404 });
    }),
  );
  return { slack, vendor };
}

function fakeCtx() {
  const promises: Promise<unknown>[] = [];
  return { promises, ctx: { waitUntil: (p: Promise<unknown>) => promises.push(p), passThroughOnException() {} } as any };
}

async function signed(body: string, secret = "test-signing-secret") {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${await hmacHex(secret, `v0:${ts}:${body}`)}`;
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": sig },
    body,
  };
}
const signedPayload = (payload: unknown) => signed(`payload=${encodeURIComponent(JSON.stringify(payload))}`);
const signedCommand = (fields: Record<string, string>) => signed(new URLSearchParams(fields).toString());

/** A view as Slack sends it back: our modal plus state values keyed by block_id/action_id. */
function viewWith(env: any, st: ModalState, values: Record<string, Record<string, unknown>> = {}) {
  return { id: "V1", hash: "h1", ...requestModal(env, st), state: { values } };
}

let env: any;
beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env, ENABLED_YAML);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("routing", () => {
  it("/slack/commands rejects bad signatures and opens the modal for /purchase", async () => {
    const { slack } = fakeWorld();
    const { ctx } = fakeCtx();
    const bad = await signed("command=%2Fpurchase&trigger_id=T1", "wrong");
    expect((await slackRoutes.request("/commands", bad, env, ctx)).status).toBe(401);

    const res = await slackRoutes.request("/commands", await signedCommand({ command: "/purchase", trigger_id: "T1", user_id: "U1", user_name: "sam" }), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
    const open = slack.find((c) => c.method === "views.open")!;
    expect(open.body.trigger_id).toBe("T1");
    expect(open.body.view.callback_id).toBe(VIEW_REQUEST);
    const vendorBlock = open.body.view.blocks.find((b: any) => b.block_id === "vendor");
    expect(vendorBlock.element.options.at(-1).value).toBe("other");

    const unknown = await slackRoutes.request("/commands", await signedCommand({ command: "/nope", trigger_id: "T2" }), env, ctx);
    expect(await unknown.text()).toBe("That command isn't available.");
  });

  it("opens the modal from the global shortcut", async () => {
    const { slack } = fakeWorld();
    const { ctx, promises } = fakeCtx();
    const res = await slackRoutes.request("/interactions", await signedPayload({ type: "shortcut", callback_id: "purchases:request", trigger_id: "T9", user: { id: "U1" } }), env, ctx);
    expect(res.status).toBe(200);
    await Promise.all(promises);
    expect(slack.find((c) => c.method === "views.open")?.body.trigger_id).toBe("T9");
  });

  it("skips every handler while the app is switched off", async () => {
    await seedConfig(env); // purchases off by default
    const { slack } = fakeWorld();
    const { ctx, promises } = fakeCtx();
    const cfg = await getConfig(env);
    expect(slackCommandHandler("/purchase", cfg)).toBeUndefined();
    expect(slackShortcutHandler("purchases:request", cfg)).toBeUndefined();
    expect(slackOptionsHandler(ACTION_TAGS, cfg)).toBeUndefined();
    expect(slackCommandHandler("/purchase")).toBeTypeOf("function");

    const cmd = await slackRoutes.request("/commands", await signedCommand({ command: "/purchase", trigger_id: "T1" }), env, ctx);
    expect(await cmd.text()).toBe("That command isn't available.");
    await slackRoutes.request("/interactions", await signedPayload({ type: "shortcut", callback_id: "purchases:request", trigger_id: "T9", user: { id: "U1" } }), env, ctx);
    await Promise.all(promises);
    const opts = await slackRoutes.request("/options", await signedPayload({ type: "block_suggestion", action_id: ACTION_TAGS, value: "dri", user: { id: "U1" } }), env, ctx);
    expect(await opts.json()).toEqual({ options: [] });
    expect(slack).toEqual([]);
  });
});

describe("typeahead", () => {
  it("searches the chosen vendor for parts", async () => {
    const { vendor } = fakeWorld();
    const { ctx } = fakeCtx();
    const view = viewWith(env, { v: "wcp", r: 0, i: [] }, { vendor: { [ACTION_VENDOR]: { type: "static_select", selected_option: { value: "wcp" } } } });
    const res = await slackRoutes.request("/options", await signedPayload({ type: "block_suggestion", action_id: ACTION_PART, value: "kraken", view, user: { id: "U1" } }), env, ctx);
    const body: any = await res.json();
    expect(vendor.some((u) => u.startsWith("https://wcproducts.com/search/suggest.json"))).toBe(true);
    // One group whose heading explains the stock marks.
    expect(body.option_groups).toHaveLength(1);
    expect(body.option_groups[0].label.text).toBe(STOCK_KEY);
    const opts = body.option_groups[0].options;
    expect(opts.length).toBeGreaterThan(0);
    const first = opts[0];
    expect(first.text.type).toBe("plain_text");
    expect(first.text.text).toMatch(/^✅ \$217\.99 · Kraken X60/); // stock and price first, never cut off
    expect(first.value).toBe("h:wcp-0940");
    for (const o of opts) {
      expect(Array.from(o.text.text as string).length).toBeLessThanOrEqual(75);
      expect(o.value.length).toBeLessThanOrEqual(150);
    }
  });

  it("answers a fast search directly, with no background work", async () => {
    fakeWorld();
    const { ctx, promises } = fakeCtx();
    const view = viewWith(env, { v: "wcp", r: 0, i: [] }, { vendor: { [ACTION_VENDOR]: { selected_option: { value: "wcp" } } } });
    const body: any = await (await slackRoutes.request("/options", await signedPayload({ type: "block_suggestion", action_id: ACTION_PART, value: "kraken x60", view, user: { id: "U1" } }), env, ctx)).json();
    expect(body.option_groups[0].options.length).toBeGreaterThan(0);
    expect(promises).toEqual([]);
  });

  /** A WCP that answers its search only when told to (a fresh Response per call). */
  function slowVendor() {
    const vendor: string[] = [];
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = typeof input === "string" ? input : input.url;
        vendor.push(url);
        if (!url.startsWith("https://wcproducts.com/search/suggest.json")) return new Response("not found", { status: 404 });
        await gate;
        return json(fixture("wcp-suggest.json"));
      }),
    );
    const searches = () => vendor.filter((u) => u.includes("suggest.json")).length;
    const view = viewWith(env, { v: "wcp", r: 0, i: [] }, { vendor: { [ACTION_VENDOR]: { selected_option: { value: "wcp" } } } });
    const send = async (value: string, ctx: any) =>
      slackRoutes.request("/options", await signedPayload({ type: "block_suggestion", action_id: ACTION_PART, value, view, user: { id: "U1" } }), env, ctx);
    /** A search the vendor doesn't answer in time: checks the deadline, returns the body. */
    const askSlow = async (value: string, ctx: any) => {
      const pending = send(value, ctx);
      let done = false;
      void pending.then(() => (done = true));
      // Wait (real time, not a number of turns: a loaded CI runner needs more of them) until the
      // handler has set its deadline timer. performance.now and setImmediate are never faked here.
      const giveUp = performance.now() + 10_000;
      while (vi.getTimerCount() === 0 && performance.now() < giveUp) await new Promise((r) => setImmediate(r));
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(OPTIONS_DEADLINE_MS - 1);
      expect(done).toBe(false); // still waiting on the vendor just before the deadline
      await vi.advanceTimersByTimeAsync(1);
      return (await (await pending).json()) as any;
    };
    return { answer, searches, send, askSlow };
  }
  const HINT = { options: [{ text: { type: "plain_text", text: STILL_SEARCHING, emoji: true }, value: "none" }] };

  it("answers in time when the vendor is slow, finishes in the background and serves the cache next", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const v = slowVendor();

      // 1. The vendor hasn't answered by the deadline: a hint, and the search keeps running.
      const first = fakeCtx();
      expect(await v.askSlow("Kraken", first.ctx)).toEqual(HINT);
      expect(first.promises).toHaveLength(1);
      expect(v.searches()).toBe(1);

      // 2. The same words while it's still running: the hint at once (no timers advanced, so it
      // awaits nothing of the first request), no vendor call, no background work.
      const second = fakeCtx();
      expect(await (await v.send("kraken ", second.ctx)).json()).toEqual(HINT);
      expect(second.promises).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(v.searches()).toBe(1);

      // 3. The vendor answers; the background work caches it without tripping the breaker.
      v.answer();
      await Promise.all(first.promises);
      expect(searchMarkCount()).toBe(0);
      const guard = await env.DB.prepare("SELECT breaker_until, breaker_level FROM purchase_fetch_guard WHERE host = 'wcproducts.com'").first();
      expect(guard).toMatchObject({ breaker_until: 0, breaker_level: 0 });

      // 4. Next time it's served from the cache, at once.
      const third = fakeCtx();
      const res: any = await (await v.send("kraken", third.ctx)).json();
      expect(res.option_groups[0].options[0].value).toBe("h:wcp-0940");
      expect(third.promises).toEqual([]);
      expect(v.searches()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stale in-progress mark doesn't block the words", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const v = slowVendor();
      const first = fakeCtx();
      expect(await v.askSlow("falcon", first.ctx)).toEqual(HINT);
      expect(v.searches()).toBe(1);

      // Its background work never finished (cut off): once the mark is old, search again.
      vi.setSystemTime(Date.now() + SEARCH_MARK_MS);
      const again = fakeCtx();
      expect(await v.askSlow("falcon", again.ctx)).toEqual(HINT);
      expect(v.searches()).toBe(2);
      expect(again.promises).toHaveLength(1);

      // Both settle; the marks are gone.
      v.answer();
      await Promise.all(first.promises);
      await Promise.all(again.promises);
      expect(searchMarkCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for a store first, and answers block_suggestion on /slack/interactions too", async () => {
    fakeWorld();
    const { ctx } = fakeCtx();
    const view = viewWith(env, { r: 0, i: [] });
    const res = await slackRoutes.request("/interactions", await signedPayload({ type: "block_suggestion", action_id: ACTION_PART, value: "kraken", view, user: { id: "U1" } }), env, ctx);
    expect(await res.json()).toEqual({ options: [{ text: { type: "plain_text", text: "Pick a store first", emoji: true }, value: "none" }] });
  });

  it("offers existing tags plus a new one", async () => {
    fakeWorld();
    const { ctx } = fakeCtx();
    await env.DB.prepare("INSERT INTO purchase_tags (name, created_by, created_at) VALUES ('Drivetrain', 't', 1), ('Electrical', 't', 1)").run();
    const ask = async (value: string) =>
      (await (await slackRoutes.request("/options", await signedPayload({ type: "block_suggestion", action_id: ACTION_TAGS, value, user: { id: "U1" } }), env, ctx)).json()) as any;

    const dri = await ask("dri");
    expect(dri.options.map((o: any) => o.text.text)).toEqual(["Drivetrain", "➕ New tag: dri"]);
    expect(dri.options[1].value).toBe("new:dri");
    const exact = await ask("drivetrain");
    expect(exact.options.map((o: any) => o.text.text)).toEqual(["Drivetrain"]);
    const all = await ask("");
    expect(all.options.map((o: any) => o.text.text)).toEqual(expect.arrayContaining(["Drivetrain", "Electrical"]));
  });

  it("formats hits within Slack's limits", () => {
    const text = hitText({ vendorKey: "wcp", handle: "x", name: "A".repeat(200), url: null, imageUrl: null, sku: "WCP-0940", priceCents: 1999, priceMaxCents: 2999, inStock: false });
    expect(Array.from(text).length).toBeLessThanOrEqual(75);
    expect(text.startsWith("❌ $19.99+ · AAA")).toBe(true);
  });
});

describe("request modal", () => {
  it("shows variants after a part is picked, then adds the item", async () => {
    const { slack } = fakeWorld();
    const { ctx, promises } = fakeCtx();
    const view = viewWith(env, { v: "andymark", r: 0, i: [] }, { vendor: { [ACTION_VENDOR]: { selected_option: { value: "andymark" } } } });
    await slackRoutes.request(
      "/interactions",
      await signedPayload({
        type: "block_actions",
        user: { id: "U1" },
        view,
        actions: [{ action_id: ACTION_PART, block_id: "part_0", selected_option: { value: "h:compliant-wheels", text: { type: "plain_text", text: "Compliant Wheels · $6.20+ · ✅" } } }],
      }),
      env,
      ctx,
    );
    await Promise.all(promises);
    const upd = slack.find((c) => c.method === "views.update")!;
    expect(upd.body.view_id).toBe("V1");
    expect(upd.body.hash).toBe("h1");
    const variantBlock = upd.body.view.blocks.find((b: any) => b.block_id === "variant_0");
    expect(variantBlock.element.option_groups[0].label.text).toBe(STOCK_KEY);
    const variantOpts = variantBlock.element.option_groups[0].options;
    expect(variantOpts.length).toBeGreaterThan(1);
    expect(variantOpts[0].text.text).toMatch(/^[✅❌❔] \$/);
    expect(readState(upd.body.view).p).toEqual({ ref: "h:compliant-wheels", n: "Compliant Wheels" });

    // Pick the second variant, qty 4, Add item.
    const picked = variantOpts[1];
    const view2 = {
      id: "V1",
      hash: "h2",
      ...upd.body.view,
      state: { values: { variant_0: { [ACTION_VARIANT]: { selected_option: picked } }, qty_0: { [ACTION_QTY]: { value: "4" } } } },
    };
    slack.length = 0;
    const p2 = fakeCtx();
    await slackRoutes.request("/interactions", await signedPayload({ type: "block_actions", user: { id: "U1" }, view: view2, actions: [{ action_id: ACTION_ADD, block_id: "add_0", value: "add" }] }), env, p2.ctx);
    await Promise.all(p2.promises);
    const after = readState(slack.find((c) => c.method === "views.update")!.body.view);
    expect(after.r).toBe(1);
    expect(after.p).toBeUndefined();
    expect(after.i).toHaveLength(1);
    expect(after.i[0]).toMatchObject({ k: "andymark", src: "v", h: "compliant-wheels", n: "Compliant Wheels", vl: "3/8 in Hex / 2 inch / 40A", s: "am-3571_orange", c: 620, q: 4 });
    expect(after.i[0].u).toBeUndefined(); // rebuilt from the handle on submit
  });

  it("adds an other-store item typed by hand", async () => {
    const { slack } = fakeWorld();
    const { ctx, promises } = fakeCtx();
    const view = viewWith(env, { v: "other", r: 2, i: [] }, {
      store_2: { "purchases:store": { value: "Amazon" } },
      name_2: { "purchases:name": { value: "Zip ties <100 pk>" } },
      price_2: { "purchases:price": { value: "7.5" } },
      qty_2: { [ACTION_QTY]: { value: "2" } },
    });
    await slackRoutes.request("/interactions", await signedPayload({ type: "block_actions", user: { id: "U1" }, view, actions: [{ action_id: ACTION_ADD, value: "add" }] }), env, ctx);
    await Promise.all(promises);
    const v = slack.find((c) => c.method === "views.update")!.body.view;
    expect(readState(v).i).toEqual([{ st: "Amazon", src: "m", n: "Zip ties <100 pk>", c: 750, q: 2 }]);
    const item = v.blocks.find((b: any) => b.block_id === "item_0");
    expect(item.text.text).toContain("Zip ties &lt;100 pk&gt;");
    expect(item.text.text).toContain("$15.00");
  });

  it("submit without items returns an inline error", async () => {
    fakeWorld();
    const { ctx } = fakeCtx();
    const view = viewWith(env, { r: 0, i: [] });
    const res = await slackRoutes.request("/interactions", await signedPayload({ type: "view_submission", user: { id: "U1" }, view: { ...view, callback_id: VIEW_REQUEST } }), env, ctx);
    const body: any = await res.json();
    expect(body.response_action).toBe("errors");
    expect(Object.keys(body.errors)).toEqual(["vendor"]);
  });

  it("submit creates the request with items and tags", async () => {
    const { slack, vendor } = fakeWorld();
    const { ctx } = fakeCtx();
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, display_name, is_bot, deleted, updated_at) VALUES ('U1', 'sam', 'Sam Student', 'Sam', 0, 0, 1)").run();
    await env.DB.prepare("INSERT INTO purchase_tags (name, created_by, created_at) VALUES ('Drivetrain', 't', 1)").run();
    const drivetrain = (await env.DB.prepare("SELECT id FROM purchase_tags WHERE name = 'Drivetrain'").first()).id;
    const st: ModalState = {
      r: 3,
      i: [
        { k: "andymark", src: "v", h: "compliant-wheels", vi: "44493390708908", s: "am-3571_orange", n: "Compliant Wheels", vl: "3/8 in Hex / 2 inch / 40A", c: 620, q: 4 },
        { st: "Amazon", src: "m", n: "Zip ties", c: 750, q: 2 },
      ],
    };
    const view = viewWith(env, st, {
      tags: { [ACTION_TAGS]: { selected_options: [{ value: String(drivetrain) }, { value: "new:Spares" }] } },
      reason: { [ACTION_REASON]: { value: "Worn out" } },
      needed: { "purchases:needed_by": { selected_date: "2026-12-01" } },
      priority: { [ACTION_PRIORITY]: { selected_option: { value: "urgent" } } },
      title: { "purchases:title": { value: "" } },
    });
    const res = await slackRoutes.request("/interactions", await signedPayload({ type: "view_submission", user: { id: "U1", name: "sam" }, view: { ...view, callback_id: VIEW_REQUEST } }), env, ctx);
    const body: any = await res.json();
    expect(body.response_action).toBe("update");
    expect(JSON.stringify(body.view)).toContain("https://ww.test/purchases/my");
    expect(vendor).toEqual([]); // no vendor calls on submit
    expect(slack).toEqual([]); // and no messages

    const req = await env.DB.prepare("SELECT * FROM purchase_requests").first();
    expect(req).toMatchObject({ requester_kind: "slack", requester_id: "U1", requester_name: "Sam Student", source: "slack", priority: "urgent", reason: "Worn out", needed_by: "2026-12-01" });
    const items = (await env.DB.prepare("SELECT * FROM purchase_items WHERE request_id = ?1 ORDER BY name").bind(req.id).all()).results;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ vendor_key: "andymark", name: "Compliant Wheels", variant_id: "44493390708908", unit_price_cents: 620, qty: 4, url: "https://andymark.com/products/compliant-wheels" });
    expect(items[1]).toMatchObject({ vendor_name: "Amazon", name: "Zip ties", unit_price_cents: 750, qty: 2 });
    const tags = (await env.DB.prepare("SELECT t.name FROM purchase_request_tags rt JOIN purchase_tags t ON t.id = rt.tag_id WHERE rt.request_id = ?1 ORDER BY t.name").bind(req.id).all()).results;
    expect(tags.map((t: any) => t.name)).toEqual(["Drivetrain", "Spares"]);
  });
});
