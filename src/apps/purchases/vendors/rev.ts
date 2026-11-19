/**
 * REV Robotics (BigCommerce): REV publishes one product feed with every US product
 * (sku, name, availability_status, price, url, image_url). We fetch it at most hourly (cached in
 * D1) and search it locally. Rows sharing a URL are one product's variants; their names look like
 * "JST PH 4-pin Sensor Cables ((REV-31-1407-PK4) JST PH 4-pin Sensor Cable - 30cm - 4 Pack)".
 */
import type { Env } from "../../../env";
import type { AppConfig } from "../../../config/schema";
import type { ProductDto, SearchHit } from "../types";
import { historyUrl, REV_FEED_URL, vendorByKey } from "./sites";
import { cached, vendorFetch, VendorError, type Cached } from "./fetcher";
import { toCents } from "./shopify";

export interface RevRow {
  sku: string;
  name: string;
  availability_status: string;
  price: number | string;
  url: string;
  image_url?: string | null;
}

export function parseRevFeed(body: unknown): RevRow[] {
  if (!Array.isArray(body)) return [];
  return body.filter((r: any) => r && typeof r.sku === "string" && typeof r.name === "string" && typeof r.url === "string") as RevRow[];
}

const inStockOf = (s: string): boolean | null => (!s ? null : /out of stock|backorder|unavailable|discontinued|pre-?order/i.test(s) ? false : /available|in stock/i.test(s) ? true : null);

/**
 * Split a multi-variant row's name into base name and variant label. REV writes both
 * "Base ((SKU) Variant label)" and "Base (Variant label (SKU))".
 */
export function splitRevName(name: string): { base: string; label: string | null } {
  const m = /^(.*?)\s*\((.*)\)\s*$/.exec(name.trim());
  if (!m || !m[1].trim()) return { base: name.trim(), label: null };
  const inner = m[2].trim();
  const sku = /\(\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*\)/.exec(inner)?.[1] ?? null;
  const label = inner.replace(/\(\s*[A-Za-z0-9][A-Za-z0-9._-]*\s*\)/, "").replace(/\s+/g, " ").trim();
  return { base: m[1].trim(), label: label || sku || inner };
}

const normUrl = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return u.toLowerCase();
  }
};

/** Group feed rows into products (by URL). */
export function revProducts(rows: RevRow[], fetchedAt: number, stale = false): ProductDto[] {
  const groups = new Map<string, RevRow[]>();
  for (const r of rows) {
    const k = normUrl(r.url);
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.values()].map((g) => {
    const multi = g.length > 1;
    const base = splitRevName(g[0].name).base;
    return {
      vendorKey: "rev",
      vendorName: "REV Robotics",
      handle: null,
      name: multi ? base : g[0].name,
      url: g[0].url,
      imageUrl: g[0].image_url ?? null,
      variants: g.map((r) => ({
        variantId: null,
        sku: r.sku,
        label: multi ? splitRevName(r.name).label : null,
        priceCents: toCents(r.price),
        inStock: inStockOf(r.availability_status),
      })),
      historyUrl: historyUrl("rev", g[0].sku),
      fetchedAt,
      stale,
    };
  });
}

/** Every word must appear in the name or SKU (case-insensitive). Best: SKU match, then name starts. */
export function searchRevProducts(products: ProductDto[], q: string, limit = 25): ProductDto[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: Array<{ p: ProductDto; s: number }> = [];
  for (const p of products) {
    const hay = `${p.name} ${p.variants.map((v) => `${v.sku ?? ""} ${v.label ?? ""}`).join(" ")}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const ql = q.toLowerCase().trim();
    const s = (p.variants.some((v) => v.sku?.toLowerCase() === ql) ? 100 : 0) + (p.name.toLowerCase().startsWith(words[0]) ? 10 : 0) - p.name.length / 1000;
    scored.push({ p, s });
  }
  return scored.sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.p);
}

export function revHit(p: ProductDto): SearchHit {
  const prices = p.variants.map((v) => v.priceCents).filter((x): x is number => x !== null);
  const stock = p.variants.map((v) => v.inStock);
  return {
    vendorKey: "rev",
    handle: null,
    name: p.name,
    url: p.url,
    imageUrl: p.imageUrl,
    sku: p.variants.length === 1 ? p.variants[0].sku : null,
    priceCents: prices.length ? Math.min(...prices) : null,
    priceMaxCents: prices.length ? Math.max(...prices) : null,
    inStock: stock.some((s) => s === true) ? true : stock.every((s) => s === false) ? false : null,
    product: p,
  };
}

/** REV's feed, cache-first (fetched at most once an hour). */
export async function revFeed(env: Env, cfg: AppConfig | undefined, timeoutMs?: number): Promise<Cached<RevRow[]>> {
  if (!vendorByKey("rev")) throw new Error("REV not configured");
  const r = await cached<RevRow[]>(env, "rev", "feed", async () => {
    const res = await vendorFetch(env, cfg, REV_FEED_URL, { expect: "json", timeoutMs: timeoutMs ?? 10_000 });
    if (res.status !== 200) throw new VendorError("dashboard.revrobotics.com", res.status, `feed HTTP ${res.status}`);
    const rows = parseRevFeed(JSON.parse(res.text));
    if (!rows.length) throw new VendorError("dashboard.revrobotics.com", res.status, "empty feed");
    // Keep only what we use (smaller D1 row).
    return rows.map((x) => ({ sku: x.sku, name: x.name, availability_status: x.availability_status, price: x.price, url: x.url, image_url: x.image_url ?? null }));
  });
  if (!r) throw new Error("REV feed unavailable");
  return r;
}

/** The REV product for a revrobotics.com link or a SKU. */
export function findRevProduct(products: ProductDto[], by: { url?: string; sku?: string }): ProductDto | null {
  if (by.sku) {
    const s = by.sku.toLowerCase();
    const p = products.find((x) => x.variants.some((v) => v.sku?.toLowerCase() === s));
    if (p) return p;
  }
  if (by.url) {
    const k = normUrl(by.url);
    const p = products.find((x) => x.url && normUrl(x.url) === k);
    if (p) return p;
    // revrobotics.com/rev-11-1107/ style links are the SKU.
    const last = k.split("/").pop() ?? "";
    if (/^rev-/i.test(last)) return findRevProduct(products, { sku: last });
  }
  return null;
}
