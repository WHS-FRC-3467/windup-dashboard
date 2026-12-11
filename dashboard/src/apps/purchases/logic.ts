/** Pure helpers for the Windup Purchases pages (money, CSV paste, the saved draft). */
import type { NewItem, NewRequest, PastOrderLine, RequestDto, VendorInfo } from "../../../../src/apps/purchases/types";

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** 123456 → "$1,234.56". null/undefined → "—". */
export function money(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return "—";
  return USD.format(cents / 100);
}

/** "$1,234.5" / "1234.50" / "12" → cents. Empty or invalid → null. Negative → null. */
export function parseDollars(s: string | null | undefined): number | null {
  if (s === null || s === undefined) return null;
  const t = String(s).replace(/[$,\s]/g, "");
  if (!t) return null;
  if (!/^\d*\.?\d*$/.test(t) || t === ".") return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

/** Cents → "1234.56" for an input box (empty for null). */
export const centsToInput = (c: number | null | undefined) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));

export const lineTotal = (items: Array<{ unitPriceCents: number; qty: number }>) => items.reduce((s, i) => s + i.unitPriceCents * i.qty, 0);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Split one CSV line, honoring "quoted, fields" and "" escapes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

/**
 * Pasted CSV `sku,name,qty,unit_price[,variant]` → past-order lines. A header row starting
 * with "sku" is skipped. Returns the lines it understood and a message per line it didn't.
 */
export function parsePastedCsv(text: string): { lines: PastOrderLine[]; errors: string[] } {
  const lines: PastOrderLine[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    if (!raw.trim()) return;
    const f = splitCsvLine(raw);
    if (idx === 0 && /^sku$/i.test(f[0] ?? "")) return;
    const [sku, name, qtyS, priceS, variant] = f;
    const qty = Number(qtyS);
    const price = parseDollars(priceS);
    if (!name) errors.push(`Line ${idx + 1}: missing a name.`);
    else if (!Number.isInteger(qty) || qty < 1) errors.push(`Line ${idx + 1}: quantity "${qtyS ?? ""}" isn't a whole number.`);
    else if (price === null) errors.push(`Line ${idx + 1}: price "${priceS ?? ""}" isn't a dollar amount.`);
    else lines.push({ sku: sku || null, name, qty, unitPriceCents: price, variantLabel: variant || null });
  });
  return { lines, errors };
}

/** The request form's state (also what's kept in localStorage). */
export interface RequestDraft {
  title: string;
  reason: string;
  tagIds: number[];
  newTags: string[];
  neededBy: string;
  priority: "normal" | "urgent";
  items: NewItem[];
}

export const emptyDraft = (): RequestDraft => ({ title: "", reason: "", tagIds: [], newTags: [], neededBy: "", priority: "normal", items: [] });

/** The draft key before drafts were kept per person: dropped on sight so it can't reach the next person. */
export const LEGACY_DRAFT_KEY = "purchases:draft:v1";

/** Short stable hash (FNV-1a, 32 bit, hex), so the storage key doesn't spell out an email. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let k = 0; k < s.length; k++) {
    h ^= s.charCodeAt(k);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Where the signed-in person's request draft is kept: one per person, because shop computers are
 * shared. `me` is PurchasesMeta.me (kind "staff" with the Google email, or "student" with the Slack
 * user id); the key holds a hash of it, not the email itself.
 */
export const draftKey = (me: { kind: string; id: string }) => `purchases:draft:v2:${fnv1a(`${me.kind}:${me.id.toLowerCase()}`)}`;

type Me = { kind: string; id: string };

export function loadDraft(me: Me): RequestDraft | null {
  try {
    localStorage.removeItem(LEGACY_DRAFT_KEY);
    const s = localStorage.getItem(draftKey(me));
    if (!s) return null;
    const d = JSON.parse(s);
    if (!d || typeof d !== "object" || !Array.isArray(d.items)) return null;
    return { ...emptyDraft(), ...d };
  } catch {
    return null;
  }
}

export function saveDraft(me: Me, d: RequestDraft | null): void {
  try {
    const key = draftKey(me);
    if (!d) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(d));
  } catch {
    /* storage blocked: the draft just isn't kept */
  }
}

/** A typed whole number from `min` to `max`, or null (empty, decimals, "1e3", NaN, out of range). */
export function parseQty(text: string | undefined, min: number, max: number): number | null {
  const t = (text ?? "").trim();
  if (!/^\d{1,9}$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/**
 * Quantities typed on the Approvals page for a request's pending items (id → text): the ones that
 * differ from the item's quantity, for "Approve all", and whether every typed one is valid.
 */
export function pendingQtyEdits(pending: Array<{ id: string; qty: number }>, typed: Record<string, string>): { ok: boolean; items: Array<{ id: string; qty: number }> } {
  const items: Array<{ id: string; qty: number }> = [];
  let ok = true;
  for (const i of pending) {
    if (typed[i.id] === undefined) continue;
    const n = parseQty(typed[i.id], 1, 10_000);
    if (n === null) ok = false;
    else if (n !== i.qty) items.push({ id: i.id, qty: n });
  }
  return { ok, items };
}

/**
 * Received counts typed in the receive panel (id → text) that differ from what's recorded. A count
 * that isn't a whole number from 0 to the ordered quantity makes `ok` false (and is never sent).
 */
export function receivedEdits(items: Array<{ id: string; qty: number; receivedQty: number }>, typed: Record<string, string>): { ok: boolean; bad: Set<string>; items: Array<{ id: string; qty: number }> } {
  const out: Array<{ id: string; qty: number }> = [];
  const bad = new Set<string>();
  for (const i of items) {
    const v = typed[i.id];
    if (v === undefined) continue;
    const n = parseQty(v, 0, i.qty);
    if (n === null) bad.add(i.id);
    else if (n !== i.receivedQty) out.push({ id: i.id, qty: n });
  }
  return { ok: bad.size === 0, bad, items: out };
}

/**
 * "Arrived now" counts typed on Tracking (id → text), added to what was already received.
 * Each must be a whole number from 0 to what is still to come; returns the new received
 * totals the receive endpoint takes.
 */
export function arrivedEdits(items: Array<{ id: string; qty: number; receivedQty: number }>, typed: Record<string, string>): { ok: boolean; bad: Set<string>; items: Array<{ id: string; qty: number }> } {
  const out: Array<{ id: string; qty: number }> = [];
  const bad = new Set<string>();
  for (const i of items) {
    const v = typed[i.id];
    if (v === undefined || !v.trim()) continue;
    const n = parseQty(v, 0, Math.max(0, i.qty - i.receivedQty));
    if (n === null) bad.add(i.id);
    else if (n > 0) out.push({ id: i.id, qty: i.receivedQty + n });
  }
  return { ok: bad.size === 0, bad, items: out };
}

type SplitItem = { status: string; qty: number; receivedQty: number; unitPriceCents: number; lineCents: number };
const liveItem = (i: { status: string }) => i.status === "ordered" || i.status === "received";

/** An order's lines still on the way, with how many of each are still to come. */
export function itemsToCome<T extends SplitItem>(items: T[]): Array<T & { toCome: number }> {
  return items.filter((i) => liveItem(i) && i.receivedQty < i.qty).map((i) => ({ ...i, toCome: i.qty - i.receivedQty }));
}

/**
 * The part of an order that has arrived, for History: lines with anything received, their
 * quantity cut to what was received (and the line total with it). `orderedQty` keeps the
 * quantity ordered so a partly received line can say "4 of 10".
 */
export function itemsArrived<T extends SplitItem>(items: T[]): Array<T & { orderedQty: number }> {
  return items
    .filter((i) => liveItem(i) && i.receivedQty > 0)
    .map((i) => ({ ...i, orderedQty: i.qty, qty: i.receivedQty, lineCents: i.unitPriceCents * i.receivedQty }));
}

/** A placed order with some, not all, of its items received. */
export const partlyReceived = (o: { status: string; items: SplitItem[] }) =>
  o.status === "ordered" && o.items.some((i) => liveItem(i) && i.receivedQty > 0) && itemsToCome(o.items).length > 0;

export const draftIsEmpty = (d: RequestDraft) => !d.items.length && !d.title.trim() && !d.reason.trim() && !d.tagIds.length && !d.newTags.length && !d.neededBy;

export function draftToRequest(d: RequestDraft): NewRequest {
  return {
    title: d.title.trim() || null,
    reason: d.reason.trim() || null,
    tagIds: d.tagIds,
    newTags: d.newTags,
    neededBy: d.neededBy || null,
    priority: d.priority,
    items: d.items,
  };
}

/** A request's items as new items (for editing, or "reorder" from History). */
export function itemsAsNew(
  items: Array<{
    vendorKey: string;
    vendorName: string;
    source: NewItem["source"];
    handle: string | null;
    variantId: string | null;
    sku: string | null;
    name: string;
    variantLabel: string | null;
    url: string | null;
    imageUrl: string | null;
    unitPriceCents: number;
    qty: number;
    notes?: string | null;
  }>,
  vendors: VendorInfo[],
): NewItem[] {
  const known = new Set(vendors.map((v) => v.key));
  return items.map((i) => ({
    ...(known.has(i.vendorKey) ? { vendorKey: i.vendorKey } : { vendorKey: "other", storeName: i.vendorName }),
    source: i.source,
    handle: i.handle,
    variantId: i.variantId,
    sku: i.sku,
    name: i.name,
    variantLabel: i.variantLabel,
    url: i.url,
    imageUrl: i.imageUrl,
    unitPriceCents: i.unitPriceCents,
    qty: i.qty,
    notes: i.notes ?? null,
  }));
}

export function requestToDraft(r: RequestDto, vendors: VendorInfo[]): RequestDraft {
  const live = r.items.filter((i) => i.status !== "withdrawn" && i.status !== "cancelled" && i.status !== "denied");
  return {
    title: r.title ?? "",
    reason: r.reason ?? "",
    tagIds: r.tags.map((t) => t.id),
    newTags: [],
    neededBy: r.neededBy ?? "",
    priority: r.priority,
    items: itemsAsNew(live, vendors),
  };
}

/**
 * The store whose SKU prefix a search starts with ("WCP-2114" → WCP, "am-0028" → AndyMark).
 * Needs the prefix plus at least one more character, so typing "am" alone never switches.
 */
export function vendorForSku(query: string, vendors: Pick<VendorInfo, "key" | "skuPrefixes">[]): string | null {
  const q = query.trim().toLowerCase();
  for (const v of vendors) {
    if ((v.skuPrefixes ?? []).some((p) => q.length > p.length && q.startsWith(p.toLowerCase()))) return v.key;
  }
  return null;
}

/** Store label for a draft item. */
export function itemStore(i: NewItem, vendors: VendorInfo[]): string {
  return vendors.find((v) => v.key === i.vendorKey)?.name ?? i.storeName ?? "Other store";
}

/** Today's date "YYYY-MM-DD" in the browser's zone (fine for form defaults). */
export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Case-insensitive, trimmed tag name compare. */
export const sameTag = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Most quantity an order line may have (MAX_LINE_QTY on the server). */
export const MAX_LINE_QTY = 100_000;

/**
 * Typed ordered quantities (item id → text) against the items' current quantities: the changes
 * to send ({id, qty}, only those that differ), each item's quantity as typed (for estimates), and
 * the first problem (a blank or invalid box), if any.
 */
export function qtyChanges(
  items: Array<{ id: string; name: string; qty: number }>,
  typed: Record<string, string>,
): { changes: Array<{ id: string; qty: number }>; qtyOf: Map<string, number>; problem: string | null } {
  const changes: Array<{ id: string; qty: number }> = [];
  const qtyOf = new Map<string, number>();
  let problem: string | null = null;
  for (const i of items) {
    const raw = typed[i.id];
    if (raw === undefined) continue;
    const t = raw.trim();
    const n = /^\d+$/.test(t) ? Number(t) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > MAX_LINE_QTY) {
      problem ??= `Quantity for ${i.name} must be a whole number from 1 to ${MAX_LINE_QTY.toLocaleString("en-US")}.`;
      continue;
    }
    qtyOf.set(i.id, n);
    if (n !== i.qty) changes.push({ id: i.id, qty: n });
  }
  return { changes, qtyOf, problem };
}
