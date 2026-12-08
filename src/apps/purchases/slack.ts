/**
 * Slack side of Windup Purchases (docs/PURCHASES_PLAN.md §7): `/purchase` and the "Request parts"
 * global shortcut open a request modal. Pick a store, type to search its parts (external select,
 * answered from /slack/options), pick a variant and quantity, Add item; repeat; then tags, reason,
 * needed-by and priority, and Submit. Approvals happen on the dashboard. All ids start with
 * "purchases:". This file sends no messages (no DMs, no posts); it only opens and updates modals.
 *
 * The item list lives in the view's private_metadata (≤ 3,000 characters), kept compact with short
 * keys. Entry fields carry a revision suffix in their block_id (`qty_3`), bumped after Add item, so
 * Slack clears them; request fields keep stable block_ids, so their input survives views.update.
 */
import type { Context } from "hono";
import type { AppEnv, Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { getConfig } from "../../config/load";
import { ApiError } from "../../api/http";
import { SlackApiError, SlackClient, type Block } from "../../slack/api";
import { esc } from "../../slack/blocks";
import type { SlackActionHandler, SlackCommandHandler, SlackOptionsHandler, SlackShortcutHandler, SlackViewHandler } from "../types";
import type { NewItem, NewRequest, ProductDto, SearchHit, SearchResponse, VariantDto } from "./types";
import { cleanTagName, listTags, type Actor } from "./db";
import { createRequest } from "./ops";
import { lookupUrl, normalizeQuery, productFor, searchVendor, vendorByKey, VENDORS } from "./vendors/index";
import { productUrl } from "./vendors/sites";

export const COMMAND = "/purchase";
export const SHORTCUT_REQUEST = "purchases:request";
export const VIEW_REQUEST = "purchases:request_modal";
export const ACTION_VENDOR = "purchases:vendor";
export const ACTION_PART = "purchases:part_search";
export const ACTION_VARIANT = "purchases:variant";
export const ACTION_QTY = "purchases:qty";
export const ACTION_LINK = "purchases:link";
export const ACTION_STORE = "purchases:store";
export const ACTION_NAME = "purchases:name";
export const ACTION_PRICE = "purchases:price";
export const ACTION_ADD = "purchases:add_item";
export const ACTION_REMOVE = "purchases:remove_item";
export const ACTION_TAGS = "purchases:tag_search";
export const ACTION_REASON = "purchases:reason";
export const ACTION_NEEDED = "purchases:needed_by";
export const ACTION_PRIORITY = "purchases:priority";
export const ACTION_TITLE = "purchases:title";

/** Vendor select value for stores we can't search. */
export const OTHER = "other";
/** Value of the explanatory option shown when a search has nothing to offer. */
export const NONE = "none";
/** Most items one Slack request can hold (private_metadata is 3,000 characters). */
export const MAX_SLACK_ITEMS = 15;
const META_LIMIT = 2900;
const LOOKUP_TIMEOUT_MS = 2000;

// ---------------------------------------------------------------------------
// Modal state (private_metadata)
// ---------------------------------------------------------------------------

/** One item, compact. */
export interface MetaItem {
  /** Supported vendor key; absent for other stores. */
  k?: string;
  /** Store name (other stores). */
  st?: string;
  src: "v" | "l" | "m";
  h?: string;
  vi?: string;
  s?: string;
  n: string;
  vl?: string;
  /** URL; left out for Shopify vendor items (rebuilt from the handle). */
  u?: string;
  /** Unit price, cents. */
  c: number;
  q: number;
}

/** The picked part: `h:<handle>`, `s:<sku>` or `u:<url>` (see partValue). */
interface PickedPart {
  ref: string;
  n: string;
}

export interface ModalState {
  /** Vendor key or OTHER. */
  v?: string;
  p?: PickedPart;
  /** Entry-field revision (block_id suffix). */
  r: number;
  i: MetaItem[];
  /** One-off message shown under the entry fields. */
  e?: string;
}

export function readState(view: any): ModalState {
  try {
    const s = JSON.parse(view?.private_metadata || "{}");
    return { v: typeof s.v === "string" ? s.v : undefined, p: s.p?.ref ? s.p : undefined, r: Number(s.r) || 0, i: Array.isArray(s.i) ? s.i : [] };
  } catch {
    return { r: 0, i: [] };
  }
}

/** First element state in the view with this action_id (block_ids carry a revision suffix). */
function valueOf(view: any, actionId: string): any {
  const values = view?.state?.values ?? {};
  for (const block of Object.values<any>(values)) if (block && block[actionId]) return block[actionId];
  return undefined;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const pt = (text: string) => ({ type: "plain_text", text: clip(text, 150) || " ", emoji: true });
const md = (text: string) => ({ type: "mrkdwn", text });
const opt = (text: string, value: string) => ({ text: pt(clip(text, 75)), value });

function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

export function money(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "?";
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const stockMark = (inStock: boolean | null | undefined) => (inStock === true ? "✅" : inStock === false ? "❌" : "❔");

/** Heading shown at the top of the part and variant dropdowns (≤ 75 characters). */
export const STOCK_KEY = "✅ In stock   ❌ Out of stock   ❔ Unknown";

/** Put options under a heading that explains the stock marks. */
const withStockKey = (options: object[]) => [{ label: pt(STOCK_KEY), options }];

/**
 * Option text for a search hit, ≤ 75 characters. Stock and price come first, so a long name is
 * what gets cut off: `✅ $217.99 · Kraken X60 · WCP-0940`.
 */
export function hitText(h: SearchHit): string {
  const price = h.priceCents === null ? "price ?" : h.priceMaxCents && h.priceMaxCents > h.priceCents ? `${money(h.priceCents)}+` : money(h.priceCents);
  const head = `${stockMark(h.inStock)} ${price} · `;
  const tail = h.sku ? ` · ${h.sku}` : "";
  const room = 75 - Array.from(head).length - Array.from(tail).length;
  return `${head}${clip(h.name, Math.max(10, room))}${room >= 10 ? tail : ""}`;
}

/** Option value for a search hit (≤ 150 characters), or null when it can't be encoded. */
export function partValue(h: SearchHit): string | null {
  const v = h.handle ? `h:${h.handle}` : h.sku ? `s:${h.sku}` : h.url ? `u:${h.url}` : null;
  return v && v.length <= 150 ? v : null;
}

function partBy(ref: string): { handle?: string; sku?: string; url?: string } {
  const [kind, rest] = [ref.slice(0, 2), ref.slice(2)];
  return kind === "h:" ? { handle: rest } : kind === "s:" ? { sku: rest } : kind === "u:" ? { url: rest } : {};
}

/** `✅ $94.49 · Wired - Comes with wires…` (≤ 75 characters, stock and price first). */
function variantText(v: VariantDto): string {
  const head = `${stockMark(v.inStock)} ${money(v.priceCents)} · `;
  return `${head}${clip(v.label ?? v.sku ?? "Standard", 75 - Array.from(head).length)}`;
}

/** Option value for a variant: its Shopify id, else its position. */
const variantValue = (v: VariantDto, i: number) => v.variantId ?? `#${i}`;

function pickVariant(p: ProductDto, value: string | undefined): VariantDto | undefined {
  if (p.variants.length === 1) return p.variants[0];
  if (!value) return undefined;
  return p.variants.find((v, i) => variantValue(v, i) === value);
}

function storeOf(it: MetaItem): string {
  return it.k ? (vendorByKey(it.k)?.name ?? it.k) : (it.st ?? "Other store");
}

const total = (items: MetaItem[]) => items.reduce((sum, it) => sum + it.c * it.q, 0);

// ---------------------------------------------------------------------------
// The modal
// ---------------------------------------------------------------------------

const vendorOptions = () => [...VENDORS.map((v) => opt(v.name, v.key)), opt("Other store / paste a link", OTHER)];

function qtyInput(r: number): Block {
  return {
    type: "input",
    block_id: `qty_${r}`,
    optional: true,
    label: pt("Quantity"),
    element: { type: "number_input", action_id: ACTION_QTY, is_decimal_allowed: false, min_value: "1", max_value: "10000", initial_value: "1" },
  };
}

const addButton = (r: number): Block => ({
  type: "actions",
  block_id: `add_${r}`,
  elements: [{ type: "button", action_id: ACTION_ADD, style: "primary", text: pt("Add item"), value: "add" }],
});

/** Build the request modal. `product` is the picked part, read by the caller (null = couldn't read it). */
export function requestModal(env: Env, st: ModalState, product?: ProductDto | null): Record<string, unknown> {
  const r = st.r;
  const full = st.i.length >= MAX_SLACK_ITEMS;
  const dash = `${env.PUBLIC_BASE_URL}/purchases`;
  const blocks: Block[] = [];

  if (!st.i.length) {
    blocks.push({ type: "context", elements: [md("Pick a store, find the part, set the quantity and press *Add item*. Add as many parts as you need, then fill in the details below and *Submit*.")] });
  }

  if (full) {
    blocks.push({ type: "section", text: md(`That's ${MAX_SLACK_ITEMS} items, the most Slack can hold. Submit these, then add the rest on the <${dash}|dashboard>.`) });
  } else {
    const current = st.v ? vendorOptions().find((o) => o.value === st.v) : undefined;
    blocks.push({
      type: "input",
      block_id: "vendor",
      optional: true,
      dispatch_action: true,
      label: pt("Store"),
      element: { type: "static_select", action_id: ACTION_VENDOR, placeholder: pt("Pick a store"), options: vendorOptions(), ...(current ? { initial_option: current } : {}) },
    });

    if (st.v && st.v !== OTHER && vendorByKey(st.v)) {
      const v = vendorByKey(st.v)!;
      blocks.push({
        type: "input",
        block_id: `part_${r}`,
        optional: true,
        dispatch_action: true,
        label: pt(`${v.name} part`),
        element: {
          type: "external_select",
          action_id: ACTION_PART,
          min_query_length: 3,
          placeholder: pt("Type 3+ letters to search"),
          ...(st.p ? { initial_option: opt(st.p.n, st.p.ref) } : {}),
        },
      });
      if (st.p) {
        if (!product) {
          blocks.push({ type: "context", elements: [md(`⚠️ Couldn't read that part from ${esc(v.name)} right now. Try again in a minute, or use *Other store / paste a link*.`)] });
        } else {
          if (product.variants.length > 1) {
            const opts = product.variants.slice(0, 100).map((x, i) => opt(variantText(x), variantValue(x, i)));
            blocks.push({
              type: "input",
              block_id: `variant_${r}`,
              optional: true,
              label: pt("Variant"),
              element: { type: "static_select", action_id: ACTION_VARIANT, placeholder: pt("Pick one"), option_groups: withStockKey(opts) },
            });
            if (product.variants.length > 100) blocks.push({ type: "context", elements: [md("Showing the first 100 variants. For another one, use the dashboard.")] });
          } else if (product.variants.length === 1) {
            const x = product.variants[0];
            blocks.push({ type: "context", elements: [md(`${esc(x.sku ?? product.name)} · ${money(x.priceCents)} · ${stockMark(x.inStock)}${x.inStock === false ? " out of stock" : ""}`)] });
          }
          if (product.stale) blocks.push({ type: "context", elements: [md(`_Price and stock are from an older copy; ${esc(v.name)} isn't answering right now._`)] });
          blocks.push(qtyInput(r), addButton(r));
        }
      }
    } else if (st.v === OTHER) {
      const text = (block: string, action: string, label: string, extra: Record<string, unknown> = {}): Block => ({
        type: "input",
        block_id: `${block}_${r}`,
        optional: true,
        label: pt(label),
        element: { type: "plain_text_input", action_id: action, ...extra },
      });
      blocks.push(
        { type: "input", block_id: `link_${r}`, optional: true, label: pt("Link"), element: { type: "url_text_input", action_id: ACTION_LINK } },
        { type: "context", elements: [md("Paste a link and we'll try to fill in the name and price.")] },
        text("store", ACTION_STORE, "Store", { placeholder: pt("e.g. Amazon"), max_length: 60 }),
        text("name", ACTION_NAME, "Part name", { max_length: 200 }),
        { type: "input", block_id: `price_${r}`, optional: true, label: pt("Unit price ($)"), element: { type: "number_input", action_id: ACTION_PRICE, is_decimal_allowed: true, min_value: "0" } },
        qtyInput(r),
        addButton(r),
      );
    }
  }
  if (st.e) blocks.push({ type: "context", elements: [md(`⚠️ ${esc(st.e)}`)] });

  blocks.push({ type: "divider" }, { type: "section", block_id: "items_head", text: md(`*Items* (${st.i.length})`) });
  if (!st.i.length) blocks.push({ type: "context", elements: [md("_No items yet._")] });
  st.i.forEach((it, idx) => {
    const variant = it.vl ? ` — ${esc(it.vl)}` : "";
    blocks.push({
      type: "section",
      block_id: `item_${idx}`,
      text: md(clip(`*${esc(it.n)}*${variant}\n${esc(storeOf(it))} · ${it.q} × ${money(it.c)} = *${money(it.c * it.q)}*`, 3000)),
      accessory: { type: "button", action_id: ACTION_REMOVE, text: pt("Remove"), value: String(idx) },
    });
  });
  if (st.i.length) blocks.push({ type: "context", elements: [md(`Estimated total: *${money(total(st.i))}*`)] });

  blocks.push(
    { type: "divider" },
    {
      type: "input",
      block_id: "tags",
      optional: true,
      label: pt("Tags"),
      hint: pt("Pick a tag or type a new one."),
      element: { type: "multi_external_select", action_id: ACTION_TAGS, min_query_length: 0, max_selected_items: 10, placeholder: pt("e.g. Drivetrain") },
    },
    { type: "input", block_id: "reason", optional: true, label: pt("Why do we need it?"), element: { type: "plain_text_input", action_id: ACTION_REASON, multiline: true, max_length: 2000 } },
    { type: "input", block_id: "needed", optional: true, label: pt("Needed by"), element: { type: "datepicker", action_id: ACTION_NEEDED } },
    {
      type: "input",
      block_id: "priority",
      label: pt("Priority"),
      element: {
        type: "radio_buttons",
        action_id: ACTION_PRIORITY,
        initial_option: opt("Normal", "normal"),
        options: [opt("Normal", "normal"), opt("Urgent", "urgent")],
      },
    },
    { type: "input", block_id: "title", optional: true, label: pt("Title (optional)"), element: { type: "plain_text_input", action_id: ACTION_TITLE, max_length: 120 } },
    { type: "context", elements: [md(`A mentor approves requests on the <${dash}/my|dashboard>, where you can also edit this one.`)] },
  );

  const meta: ModalState = { v: st.v, p: st.p, r: st.r, i: st.i };
  return {
    type: "modal",
    callback_id: VIEW_REQUEST,
    title: pt("Request parts"),
    submit: pt("Submit request"),
    close: pt("Cancel"),
    private_metadata: JSON.stringify(meta),
    blocks,
  };
}

// ---------------------------------------------------------------------------
// Opening the modal
// ---------------------------------------------------------------------------

async function openRequestModal(env: Env, triggerId: string): Promise<void> {
  await SlackClient.fromEnv(env).viewsOpen(triggerId, requestModal(env, { r: 0, i: [] }));
}

/**
 * The requester as a purchases Actor: always the Slack identity, mentors too (approval happens on
 * the dashboard). A mentor's Slack-made request still shows under their My requests: on the
 * dashboard they own rows made by their own Slack id (ownsRow / staffSlackId in ./db, #42). Mapping
 * here instead (Slack id → staff email) would trust the roster's profile email to grant identity.
 */
export async function slackActor(env: Env, userId: string, fallbackName?: string | null): Promise<Actor> {
  const u = await env.DB.prepare("SELECT real_name, display_name, name FROM slack_users WHERE user_id = ?1")
    .bind(userId)
    .first<{ real_name: string | null; display_name: string | null; name: string | null }>()
    .catch(() => null);
  const name = u?.real_name || u?.display_name || u?.name || fallbackName || null;
  return { kind: "slack", id: userId, name, role: "student" };
}

const command: SlackCommandHandler = async ({ env, form }) => {
  const trigger = form.get("trigger_id");
  if (!trigger) return "Couldn't open the request form. Please try again.";
  try {
    await openRequestModal(env, trigger);
    return undefined;
  } catch (e) {
    console.error("purchases: views.open failed", e);
    return `Couldn't open the request form. Try again, or use the dashboard: ${env.PUBLIC_BASE_URL}/purchases`;
  }
};

const shortcut: SlackShortcutHandler = async ({ env, payload }) => {
  await openRequestModal(env, String(payload.trigger_id));
};

// ---------------------------------------------------------------------------
// Re-rendering after a click
// ---------------------------------------------------------------------------

async function updateView(env: Env, payload: any, view: Record<string, unknown>): Promise<void> {
  try {
    await SlackClient.fromEnv(env).call("views.update", { view_id: payload.view?.id, hash: payload.view?.hash, view });
  } catch (e) {
    // Someone clicked again before this update landed; their newer update wins.
    if (e instanceof SlackApiError && e.code === "hash_conflict") return;
    throw e;
  }
}

async function pickedProduct(env: Env, cfg: AppConfig, st: ModalState): Promise<ProductDto | null> {
  if (!st.v || !st.p) return null;
  try {
    return await productFor(env, cfg, st.v, partBy(st.p.ref), { timeoutMs: 2500 });
  } catch (e) {
    console.warn("purchases: product lookup failed", (e as Error)?.message);
    return null;
  }
}

async function render(env: Env, cfg: AppConfig, payload: any, st: ModalState, product?: ProductDto | null): Promise<void> {
  const p = product === undefined ? await pickedProduct(env, cfg, st) : product;
  let view = requestModal(env, st, p);
  if (String(view.private_metadata).length > 3000) {
    // Shouldn't happen (Add item checks), but never send Slack a view it rejects.
    view = requestModal(env, { ...st, i: st.i.slice(0, -1), e: "This list is too long for Slack. Submit it and add the rest on the dashboard." }, p);
  }
  await updateView(env, payload, view);
}

const onVendor: SlackActionHandler = async ({ env, payload, action }) => {
  const cfg = await getConfig(env);
  const st = readState(payload.view);
  const v = action.selected_option?.value as string | undefined;
  if (v === st.v) return;
  st.v = v;
  st.p = undefined;
  st.r += 1;
  await render(env, cfg, payload, st, null);
};

const onPart: SlackActionHandler = async ({ env, payload, action }) => {
  const ref = action.selected_option?.value as string | undefined;
  if (!ref || ref === NONE) return;
  const cfg = await getConfig(env);
  const st = readState(payload.view);
  const v = valueOf(payload.view, ACTION_VENDOR)?.selected_option?.value ?? st.v;
  if (!v || v === OTHER) return;
  st.v = v;
  st.p = { ref, n: clip(action.selected_option?.text?.text?.split(" · ")[0] ?? "Part", 75) };
  const product = await pickedProduct(env, cfg, st);
  if (product) st.p.n = clip(product.name, 75);
  await render(env, cfg, payload, st, product);
};

function parseQty(raw: unknown): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return 1;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : null;
}

function parseCents(raw: unknown): number | null {
  const s = String(raw ?? "").replace(/[$,\s]/g, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n < 1_000_000 ? Math.round(n * 100) : null;
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** Add the entry fields as an item. Returns an error message, or null. */
async function addFromFields(env: Env, cfg: AppConfig, payload: any, st: ModalState): Promise<string | null> {
  const view = payload.view;
  const qty = parseQty(valueOf(view, ACTION_QTY)?.value);
  if (qty === null) return "Quantity must be a whole number from 1 to 10,000.";

  if (st.v && st.v !== OTHER) {
    if (!st.p) return "Search for a part first.";
    const product = await pickedProduct(env, cfg, st);
    if (!product) return "Couldn't read that part right now. Try again in a minute.";
    const variant = pickVariant(product, valueOf(view, ACTION_VARIANT)?.selected_option?.value);
    if (!variant) return "Pick a variant first.";
    const item: MetaItem = { k: product.vendorKey, src: "v", n: product.name, c: variant.priceCents ?? 0, q: qty };
    if (product.handle) item.h = product.handle;
    if (variant.variantId) item.vi = variant.variantId;
    if (variant.sku) item.s = variant.sku;
    if (variant.label) item.vl = variant.label;
    const v = vendorByKey(product.vendorKey);
    if (product.url && !(v && product.handle && v.platform === "shopify" && productUrl(v, product.handle) === product.url)) item.u = product.url;
    st.i.push(item);
    return null;
  }

  if (st.v === OTHER) {
    const link = String(valueOf(view, ACTION_LINK)?.value ?? "").trim();
    let store = String(valueOf(view, ACTION_STORE)?.value ?? "").trim();
    let name = String(valueOf(view, ACTION_NAME)?.value ?? "").trim();
    let cents = parseCents(valueOf(view, ACTION_PRICE)?.value);
    if (link && (!name || cents === null || !store)) {
      const found = await withTimeout(lookupUrl(env, cfg, link), LOOKUP_TIMEOUT_MS);
      if (found?.kind === "invalid") return found.message;
      if (found?.kind === "product") {
        const p = found.product;
        if (p.variants.length > 1 && !name) {
          // A supported vendor's part with several variants: switch to that store so they can pick one.
          const ref = p.handle ? `h:${p.handle}` : p.url ? `u:${p.url}` : null;
          if (ref && ref.length <= 150) {
            st.v = p.vendorKey;
            st.p = { ref, n: clip(p.name, 75) };
            st.r += 1;
            st.e = `That's a ${vendorByKey(p.vendorKey)?.name ?? p.vendorName} part. Pick the variant, then press Add item.`;
            return null;
          }
        }
        const variant = p.variants.length === 1 ? p.variants[0] : undefined;
        const item: MetaItem = { k: p.vendorKey, src: "l", n: name || p.name, c: cents ?? variant?.priceCents ?? 0, q: qty };
        if (p.handle) item.h = p.handle;
        if (variant?.variantId) item.vi = variant.variantId;
        if (variant?.sku) item.s = variant.sku;
        if (variant?.label) item.vl = variant.label;
        item.u = p.url ?? link;
        st.i.push(item);
        return null;
      }
      if (found?.kind === "manual") {
        name ||= found.name ?? "";
        if (cents === null) cents = found.priceCents;
        if (!store) store = found.vendorName;
        if (found.vendorKey && name && cents !== null) {
          st.i.push({ k: found.vendorKey, src: "l", n: name, c: cents, q: qty, u: link });
          return null;
        }
      }
      if (!store) {
        try {
          store = new URL(link).hostname.replace(/^www\./, "");
        } catch {
          /* ignore */
        }
      }
    }
    if (!name) return link ? "Couldn't read the part name from that link. Type it in." : "Type the part name (or paste a link).";
    if (cents === null) return link ? "Couldn't read the price from that link. Type it in." : "Type the unit price.";
    if (!store) return "Type the store name.";
    const item: MetaItem = { st: clip(store, 60), src: link ? "l" : "m", n: clip(name, 200), c: cents, q: qty };
    if (link) item.u = link;
    st.i.push(item);
    return null;
  }
  return "Pick a store first.";
}

const onAdd: SlackActionHandler = async ({ env, payload }) => {
  const cfg = await getConfig(env);
  const st = readState(payload.view);
  if (st.i.length >= MAX_SLACK_ITEMS) return render(env, cfg, payload, st);
  const before = st.i.length;
  const r = st.r;
  const error = await addFromFields(env, cfg, payload, st);
  if (error) {
    st.e = error;
    return render(env, cfg, payload, st);
  }
  if (st.i.length > before) {
    if (JSON.stringify({ v: st.v, r: st.r + 1, i: st.i }).length > META_LIMIT) {
      st.i.pop();
      st.e = `This list is too long for Slack. Submit it and add the rest on the dashboard (${env.PUBLIC_BASE_URL}/purchases).`;
      return render(env, cfg, payload, st);
    }
    st.p = undefined;
    if (st.r === r) st.r += 1;
    return render(env, cfg, payload, st, null);
  }
  // Switched to a vendor part that needs a variant.
  await render(env, cfg, payload, st);
};

const onRemove: SlackActionHandler = async ({ env, payload, action }) => {
  const cfg = await getConfig(env);
  const st = readState(payload.view);
  const idx = Number(action.value);
  if (Number.isInteger(idx) && idx >= 0 && idx < st.i.length) st.i.splice(idx, 1);
  await render(env, cfg, payload, st);
};

// ---------------------------------------------------------------------------
// Typeahead (block_suggestion)
// ---------------------------------------------------------------------------

/**
 * Slack waits at most 3 s for options. The handler answers within OPTIONS_DEADLINE_MS of starting
 * (signature check and config load come before it); a search still running then goes on in the
 * background (waitUntil) with a vendor timeout long enough for a slow store, and fills the 1 h
 * search cache, so the next keystroke or a retry of the same words is answered from the cache.
 */
export const OPTIONS_DEADLINE_MS = 2200;
/** Vendor timeout for a typeahead search (it may finish after the answer, in the background). */
const SEARCH_TIMEOUT_MS = 8000;
export const STILL_SEARCHING = "Still searching… type another letter or try again in a moment.";

/**
 * How long a search counts as in progress. A search can make two vendor calls one after the other
 * (the suggest search, then the product page for SKU-like words), each up to SEARCH_TIMEOUT_MS.
 * An older mark is treated as absent, so a search whose background work was cut off can't block
 * its words for longer than this.
 */
export const SEARCH_MARK_MS = 2 * SEARCH_TIMEOUT_MS + 2000;
const MAX_SEARCH_MARKS = 200;

/**
 * Searches in progress in this isolate: vendor + normalized query -> when it started. Plain numbers
 * only: a Worker request must never await another request's promise (its I/O belongs to that
 * request), so a repeat of the same words while one is running gets the "still searching" hint
 * and asks the vendor nothing. The owner clears its mark once its search has settled, which is
 * after the search wrote the cache, so the next keystroke reads the cache.
 */
const searchMarks = new Map<string, number>();

function searchKey(vendor: string, query: string): string {
  return `${vendor}\n${normalizeQuery(query)}`;
}

/** Mark this search as started; false when the same search is already running (fresh mark). */
function markSearch(key: string, now: number): boolean {
  const at = searchMarks.get(key);
  if (at !== undefined && now - at < SEARCH_MARK_MS) return false;
  searchMarks.delete(key);
  if (searchMarks.size >= MAX_SEARCH_MARKS) {
    for (const [k, t] of searchMarks) if (now - t >= SEARCH_MARK_MS) searchMarks.delete(k);
    // Still full: drop the oldest (Map keeps insertion order).
    for (const k of searchMarks.keys()) {
      if (searchMarks.size < MAX_SEARCH_MARKS) break;
      searchMarks.delete(k);
    }
  }
  searchMarks.set(key, now);
  return true;
}

/** Number of searches marked in progress (tests). */
export const searchMarkCount = () => searchMarks.size;

function startSearch(env: Env, cfg: AppConfig, vendor: string, query: string, key: string, startedAt: number): Promise<SearchResponse> {
  return searchVendor(env, cfg, vendor, query, { timeoutMs: SEARCH_TIMEOUT_MS })
    .catch((e): SearchResponse => {
      console.warn("purchases: Slack part search failed", (e as Error)?.message);
      return { results: [], stale: true, note: null };
    })
    .finally(() => {
      // Only our own mark: a newer search of the same words may have replaced a stale one.
      if (searchMarks.get(key) === startedAt) searchMarks.delete(key);
    });
}

/** The promise's value, or null when it isn't ready within `ms`. Clears its timer either way. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Keep the Worker alive for work that outlives the response. */
function keepRunning(c: Context<AppEnv>, p: Promise<unknown>): void {
  const work = p.catch((e) => console.error("purchases: background work failed", e));
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // No execution context (some tests): `work` already handles its own errors.
  }
}

const partOptions: SlackOptionsHandler = async ({ c, env, cfg, payload }) => {
  const vendor: string | undefined = valueOf(payload.view, ACTION_VENDOR)?.selected_option?.value ?? readState(payload.view).v;
  if (!vendor || vendor === OTHER || !vendorByKey(vendor)) return { options: [opt("Pick a store first", NONE)] };
  const query = String(payload.value ?? "");
  const key = searchKey(vendor, query);
  const startedAt = Date.now();
  const stillSearching = { options: [opt(STILL_SEARCHING, NONE)] };
  // The same words are being searched (by an earlier request): don't ask the vendor again.
  if (!markSearch(key, startedAt)) return stillSearching;
  const search = startSearch(env, cfg, vendor, query, key, startedAt);
  const res = await within(search, OPTIONS_DEADLINE_MS);
  if (!res) {
    keepRunning(c, search);
    return stillSearching;
  }
  const options: object[] = [];
  const seen = new Set<string>();
  for (const h of res.results) {
    const value = partValue(h);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push(opt(hitText(h), value));
    if (options.length >= 100) break;
  }
  if (!options.length) return { options: [opt(res.note ?? "No parts found. Try other words, or paste a link under Other store.", NONE)] };
  return { option_groups: withStockKey(options) };
};

const tagOptions: SlackOptionsHandler = async ({ env, cfg, payload }) => {
  const typed = cleanTagName(String(payload.value ?? ""));
  const q = typed.toLowerCase();
  const tags = await listTags(env, cfg);
  const options: object[] = tags
    .filter((t) => !q || t.name.toLowerCase().includes(q))
    .slice(0, 99)
    .map((t) => opt(t.name, String(t.id)));
  if (typed && !tags.some((t) => t.name.toLowerCase() === q)) options.push(opt(`➕ New tag: ${typed}`, `new:${typed}`));
  return { options };
};

// ---------------------------------------------------------------------------
// Submit
// ---------------------------------------------------------------------------

function toNewItem(it: MetaItem): NewItem {
  const v = it.k ? vendorByKey(it.k) : undefined;
  const url = it.u ?? (v && v.platform === "shopify" && it.h ? productUrl(v, it.h) : null);
  return {
    vendorKey: it.k,
    storeName: it.st,
    source: it.src === "v" ? "vendor" : it.src === "m" ? "manual" : "link",
    handle: it.h ?? null,
    variantId: it.vi ?? null,
    sku: it.s ?? null,
    name: it.n,
    variantLabel: it.vl ?? null,
    url,
    unitPriceCents: it.c,
    qty: it.q,
  };
}

/** The NewRequest a submitted view describes. */
export function requestFromView(view: any): NewRequest {
  const st = readState(view);
  const tagIds: number[] = [];
  const newTags: string[] = [];
  for (const o of valueOf(view, ACTION_TAGS)?.selected_options ?? []) {
    const value = String(o?.value ?? "");
    if (value.startsWith("new:")) {
      const n = cleanTagName(value.slice(4));
      if (n) newTags.push(n);
    } else if (/^\d+$/.test(value)) tagIds.push(Number(value));
  }
  const text = (id: string) => {
    const s = String(valueOf(view, id)?.value ?? "").trim();
    return s || null;
  };
  return {
    title: text(ACTION_TITLE),
    reason: text(ACTION_REASON),
    neededBy: valueOf(view, ACTION_NEEDED)?.selected_date || null,
    priority: valueOf(view, ACTION_PRIORITY)?.selected_option?.value === "urgent" ? "urgent" : "normal",
    tagIds,
    newTags,
    items: st.i.map(toNewItem),
  };
}

function errorBlock(view: any, prefix: string): string | null {
  const blocks: any[] = view?.blocks ?? [];
  return blocks.find((b) => b?.type === "input" && (b.block_id === prefix || String(b.block_id).startsWith(`${prefix}_`)))?.block_id ?? null;
}

const submit: SlackViewHandler = async ({ env, payload }) => {
  const view = payload.view;
  const st = readState(view);
  const userId = String(payload.user?.id ?? "");
  // Errors must point at an input block that's in the view.
  const errorAt = (msg: string) => {
    const at = (st.p ? errorBlock(view, "part") : null) ?? errorBlock(view, "vendor") ?? "reason";
    return { response_action: "errors", errors: { [at]: msg } };
  };
  if (!st.i.length) return errorAt(st.p ? "Press Add item to add this part to the request." : "Add at least one item (pick a part and press Add item).");
  if (!userId) return errorAt("Couldn't tell who you are. Please try again.");

  const cfg = await getConfig(env);
  const input = requestFromView(view);
  const actor = await slackActor(env, userId, payload.user?.name ?? payload.user?.username);
  try {
    await createRequest(env, cfg, actor, input, { source: "slack", verifyPrices: false });
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) {
      if (/needed-by/i.test(e.message)) return { response_action: "errors", errors: { needed: e.message } };
      return errorAt(e.message);
    }
    console.error("purchases: Slack request failed", e);
    return errorAt("Something went wrong saving the request. Please try again.");
  }
  const n = input.items.length;
  const what = input.title ? `*${esc(input.title)}*` : `Your request`;
  return {
    response_action: "update",
    view: {
      type: "modal",
      title: pt("Request sent"),
      close: pt("Done"),
      blocks: [
        {
          type: "section",
          text: md(`${what} (${n} item${n === 1 ? "" : "s"}, about ${money(input.items.reduce((s, it) => s + it.unitPriceCents * it.qty, 0))}) is waiting for a mentor's approval.`),
        },
        { type: "section", text: md(`<${env.PUBLIC_BASE_URL}/purchases/my|Open your requests on the dashboard> to follow it or make changes.`) },
      ],
    },
  };
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const noop: SlackActionHandler = async () => {};

export const slackActions: Record<string, SlackActionHandler> = {
  [ACTION_VENDOR]: onVendor,
  [ACTION_PART]: onPart,
  [ACTION_ADD]: onAdd,
  [ACTION_REMOVE]: onRemove,
  // Inputs read on Add item / Submit; registered so a dispatch from them is acknowledged quietly.
  [ACTION_VARIANT]: noop,
  [ACTION_TAGS]: noop,
};

export const slackViews: Record<string, SlackViewHandler> = { [VIEW_REQUEST]: submit };
export const slackCommands: Record<string, SlackCommandHandler> = { [COMMAND]: command };
export const slackShortcuts: Record<string, SlackShortcutHandler> = { [SHORTCUT_REQUEST]: shortcut };
export const slackOptions: Record<string, SlackOptionsHandler> = { [ACTION_PART]: partOptions, [ACTION_TAGS]: tagOptions };
