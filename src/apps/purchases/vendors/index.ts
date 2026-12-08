/**
 * Vendor lookups for Purchases: search one vendor, read one product, read a pasted link, and
 * re-check price/stock. Everything goes through ./fetcher.ts (guard + cache). Used by the
 * dashboard API, the Slack modal (typeahead) and the daily stock re-check.
 */
import type { Env } from "../../../env";
import type { AppConfig } from "../../../config/schema";
import type { LookupResponse, ProductDto, SearchHit, SearchResponse, VendorInfo } from "../types";
import { apiHost, REV_FEED_HOST, vendorByKey, vendorInfo, vendorOfUrl, VENDORS, type VendorSite } from "./sites";
import { cached, hostAvailable, VendorBusy } from "./fetcher";
import { handleOfUrl, productShopify, resolveShortLink, searchShopify } from "./shopify";
import { findRevProduct, revFeed, revHit, revProducts, searchRevProducts } from "./rev";
import { isPublicUrl, readOtherStore, storeNameForHost } from "./generic";

export { VENDORS, vendorByKey, vendorOfUrl, historyUrl, cartPermalink, resolveVendor, storeKey, canonicalVendorKey } from "./sites";

const HOUR = 3_600_000;

/**
 * Cache key version. Bump it when what we read from a vendor (or how we read it) changes, so rows
 * saved by older code are never served, not even as the "vendor is busy" fallback (kept 7 days).
 * v2: SKU search fields + preorder stock (currentlyNotInStock).
 */
const CACHE_V = "v2";

export async function vendorList(env: Env): Promise<VendorInfo[]> {
  const now = Date.now();
  return Promise.all(VENDORS.map(async (v) => vendorInfo(v, await hostAvailable(env, v.platform === "rev" ? REV_FEED_HOST : apiHost(v), now))));
}

export const normalizeQuery = (q: string) => q.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);

function ageNote(v: VendorSite, fetchedAt: number, now: number): string {
  const h = Math.max(1, Math.round((now - fetchedAt) / HOUR));
  return `${v.name} isn't answering right now; showing results from ${h} h ago.`;
}

/** "wcp-2114", "am-0028", "sds-mk4i": letters, a dash, then a code with digits. */
export const SKU_LIKE = /^[a-z]{2,5}-(?=[a-z0-9-]*\d)[a-z0-9-]{2,30}$/;

/** A search hit that already carries its product (opens without a second lookup). */
export function hitOfProduct(p: ProductDto, sku: string): SearchHit {
  const match = p.variants.find((x) => x.sku?.toLowerCase() === sku.toLowerCase());
  const prices = p.variants.map((x) => x.priceCents).filter((x): x is number => x !== null);
  const stock = p.variants.map((x) => x.inStock);
  return {
    vendorKey: p.vendorKey,
    handle: p.handle,
    name: p.name,
    url: p.url,
    imageUrl: p.imageUrl,
    sku: match?.sku ?? (p.variants.length === 1 ? p.variants[0].sku : null),
    priceCents: match?.priceCents ?? (prices.length ? Math.min(...prices) : null),
    priceMaxCents: match?.priceCents ?? (prices.length ? Math.max(...prices) : null),
    inStock: match ? match.inStock : stock.some((s) => s === true) ? true : stock.every((s) => s === false) && stock.length ? false : null,
    product: p,
  };
}

/**
 * Search one vendor. Cache-first (1 h per normalized query). Over budget or backing off:
 * cached results with a note, or an empty list with a note (never an error).
 */
export async function searchVendor(env: Env, cfg: AppConfig | undefined, vendorKey: string, query: string, opts: { timeoutMs?: number } = {}): Promise<SearchResponse> {
  const v = vendorByKey(vendorKey);
  const q = normalizeQuery(query);
  if (!v || q.length < 2) return { results: [], stale: false, note: null };
  const now = Date.now();
  try {
    if (v.platform === "rev") {
      const feed = await revFeed(env, cfg, opts.timeoutMs);
      const results = searchRevProducts(revProducts(feed.value, feed.fetchedAt, feed.stale), q).map(revHit);
      return { results, stale: feed.stale, note: feed.stale ? ageNote(v, feed.fetchedAt, now) : null };
    }
    const r = await cached<SearchHit[]>(env, v.key, `search:${CACHE_V}:${q}`, () => searchShopify(env, cfg, v, q, opts.timeoutMs));
    let results = r?.value ?? [];
    if (!results.length && SKU_LIKE.test(q)) {
      // Some stores hide parts from their search (WCP's "reference only" pages) but still name
      // the page after the SKU: wcproducts.com/products/wcp-2114.
      const p = await productFor(env, cfg, v.key, { handle: q }, { timeoutMs: opts.timeoutMs }).catch(() => null);
      if (p) results = [hitOfProduct(p, q)];
    }
    return { results, stale: !!r?.stale, note: r?.stale ? ageNote(v, r.fetchedAt, now) : null };
  } catch (e) {
    const busy = e instanceof VendorBusy;
    console.warn(`purchases: search ${v.key} failed`, (e as Error)?.message);
    return { results: [], stale: true, note: busy ? `${v.name} has had a lot of searches from us; try again in a minute, or paste a link.` : `${v.name} isn't answering right now. Paste a link or enter the part by hand.` };
  }
}

/** One product by vendor + handle (Shopify) or SKU/URL (REV). Cache-first (1 h). */
export async function productFor(
  env: Env,
  cfg: AppConfig | undefined,
  vendorKey: string,
  by: { handle?: string | null; sku?: string | null; url?: string | null },
  opts: { fresh?: boolean; timeoutMs?: number } = {},
): Promise<ProductDto | null> {
  const v = vendorByKey(vendorKey);
  if (!v) return null;
  if (v.platform === "rev") {
    const feed = await revFeed(env, cfg, opts.timeoutMs);
    const p = findRevProduct(revProducts(feed.value, feed.fetchedAt, feed.stale), { sku: by.sku ?? undefined, url: by.url ?? undefined });
    return p;
  }
  const handle = by.handle ?? (by.url ? handleOfUrl(new URL(by.url)) : null);
  if (!handle) return null;
  const r = await cached<ProductDto>(env, v.key, `product:${CACHE_V}:${handle}`, () => productShopify(env, cfg, v, handle, opts.timeoutMs), { ttlMs: opts.fresh ? 5 * 60_000 : HOUR });
  if (!r) return null;
  return { ...r.value, fetchedAt: r.fetchedAt, stale: r.stale };
}

/** What a pasted link is: a supported vendor's product, or an other-store page we read best-effort. */
export async function lookupUrl(env: Env, cfg: AppConfig | undefined, raw: string): Promise<LookupResponse | { kind: "invalid"; message: string }> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { kind: "invalid", message: "That doesn't look like a link." };
  }
  if (!isPublicUrl(url)) return { kind: "invalid", message: "Only public http(s) links work." };
  const v = vendorOfUrl(url);
  if (v) {
    try {
      let target = url;
      if (v.platform === "shopify" && !handleOfUrl(url)) target = (await resolveShortLink(env, cfg, url)) ?? url;
      const p = await productFor(env, cfg, v.key, { url: target.toString() });
      if (p) return { kind: "product", product: p };
    } catch (e) {
      console.warn(`purchases: lookup ${v.key} failed`, (e as Error)?.message);
    }
    return { kind: "manual", vendorKey: v.key, vendorName: v.name, url: url.toString(), name: null, priceCents: null, imageUrl: null, note: `Couldn't read that ${v.name} page right now. Fill in the part by hand.` };
  }
  const store = storeNameForHost(url.hostname);
  const page = await readOtherStore(env, cfg, url);
  return {
    kind: "manual",
    vendorKey: "",
    vendorName: store,
    url: url.toString(),
    name: page?.name ?? null,
    priceCents: page?.priceCents ?? null,
    imageUrl: page?.imageUrl ?? null,
    note: page?.name ? `Filled in from the ${store} page. Check the name and price.` : `${store} doesn't let us read its pages. Type the name and price.`,
  };
}

/** Fresh price/stock for one item (re-check). Null when it can't be read. */
export async function recheck(
  env: Env,
  cfg: AppConfig | undefined,
  item: { vendor_key: string; handle: string | null; variant_id: string | null; sku: string | null; url: string | null },
): Promise<{ priceCents: number | null; inStock: boolean | null } | null> {
  const v = vendorByKey(item.vendor_key);
  if (!v) return null;
  try {
    const p = await productFor(env, cfg, v.key, { handle: item.handle, sku: item.sku, url: item.url }, { fresh: true });
    if (!p) return null;
    const variant =
      p.variants.find((x) => item.variant_id && x.variantId === item.variant_id) ??
      p.variants.find((x) => item.sku && x.sku?.toLowerCase() === item.sku.toLowerCase()) ??
      (p.variants.length === 1 ? p.variants[0] : undefined);
    return variant ? { priceCents: variant.priceCents, inStock: variant.inStock } : null;
  } catch {
    return null;
  }
}

/** Letters and digits only, lowercase: "MK5n Swerve Module" -> "mk5nswervemodule". */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** A search hit is the same product as an item only when the names match (or the SKU does). */
export function sameProduct(itemName: string, hitName: string): boolean {
  const a = squash(itemName);
  const b = squash(hitName);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 8 && long.startsWith(short);
}

/**
 * The vendor's photo (and product link) for an item that has none, e.g. one recorded from an
 * order email. Supported vendors only; cache-first through the polite fetcher. Never guesses:
 * returns null unless the link, handle, SKU or an exact-enough name identifies the product.
 */
export async function findProductPhoto(
  env: Env,
  cfg: AppConfig | undefined,
  item: { vendor_key: string; handle: string | null; sku: string | null; url: string | null; name: string },
): Promise<{ imageUrl: string; url: string | null; handle: string | null } | null> {
  const v = vendorByKey(item.vendor_key);
  if (!v) return null;
  const pick = (p: ProductDto | null) => (p?.imageUrl ? { imageUrl: p.imageUrl, url: p.url, handle: p.handle } : null);
  if (item.handle || item.url || (v.platform === "rev" && item.sku)) {
    const p = await productFor(env, cfg, v.key, { handle: item.handle, sku: item.sku, url: item.url });
    if (p) return pick(p);
  }
  for (const q of [item.sku, item.name].filter((x): x is string => !!x && x.trim().length >= 2)) {
    const res = await searchVendor(env, cfg, v.key, q);
    // Busy or down (searchVendor never throws): leave it for a later try instead of giving up.
    if (!res.results.length && res.stale) throw new Error(res.note ?? `${v.name} unavailable`);
    const bySku = item.sku ? res.results.find((h) => h.sku?.toLowerCase() === item.sku!.toLowerCase() || h.product?.variants.some((x) => x.sku?.toLowerCase() === item.sku!.toLowerCase())) : undefined;
    const hit = bySku ?? res.results.find((h) => sameProduct(item.name, h.name));
    if (!hit) continue;
    if (hit.imageUrl) return { imageUrl: hit.imageUrl, url: hit.url, handle: hit.handle };
    if (hit.handle) return pick(await productFor(env, cfg, v.key, { handle: hit.handle }));
  }
  return null;
}

