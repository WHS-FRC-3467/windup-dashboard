/**
 * Shopify stores (WCP, AndyMark, CTRE, TTB, SDS, ...): the store's own product search
 * (`/search/suggest.json`) and its public Storefront API (`product(handle:)`), which gives every
 * variant's id, SKU, price and availability without an access token.
 */
import type { Env } from "../../../env";
import type { AppConfig } from "../../../config/schema";
import type { ProductDto, SearchHit, VariantDto } from "../types";
import { apiHost, historyUrl, productUrl, type VendorSite } from "./sites";
import { vendorFetch, VendorError } from "./fetcher";

export const SHOPIFY_API_VERSION = "2026-10";

export const toCents = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
};

/** The product handle in a `/products/<handle>` link (also `/collections/x/products/<handle>`). */
export function handleOfUrl(url: URL): string | null {
  const parts = url.pathname.split("/").filter(Boolean);
  const i = parts.indexOf("products");
  const h = i === -1 ? undefined : parts[i + 1];
  if (!h) return null;
  try {
    return decodeURIComponent(h).replace(/\.(json|js)$/, "");
  } catch {
    return null; // a malformed escape like "%zz": not a handle we can look up
  }
}

/** Parse a `/search/suggest.json` response. */
export function parseSuggest(v: VendorSite, body: unknown): SearchHit[] {
  const products = (body as any)?.resources?.results?.products;
  if (!Array.isArray(products)) return [];
  return products
    .filter((p: any) => p && typeof p.handle === "string" && typeof p.title === "string")
    .map((p: any): SearchHit => {
      const img = typeof p.image === "string" ? p.image : (p.featured_image?.url ?? null);
      return {
        vendorKey: v.key,
        handle: p.handle,
        name: p.title,
        url: productUrl(v, p.handle),
        imageUrl: img && img.startsWith("//") ? `https:${img}` : img,
        sku: null,
        priceCents: toCents(p.price_min ?? p.price),
        priceMaxCents: toCents(p.price_max ?? p.price),
        inStock: typeof p.available === "boolean" ? p.available : null,
      };
    });
}

export async function searchShopify(env: Env, cfg: AppConfig | undefined, v: VendorSite, q: string, timeoutMs?: number): Promise<SearchHit[]> {
  const qs = new URLSearchParams({
    q,
    "resources[type]": "product",
    "resources[limit]": "10",
    "resources[options][unavailable_products]": "last",
    // Shopify's default fields leave out SKUs, so "WCP-2114" found nothing.
    "resources[options][fields]": "title,product_type,variants.title,variants.sku,vendor,tag",
  });
  const r = await vendorFetch(env, cfg, `https://${apiHost(v)}/search/suggest.json?${qs}`, { expect: "json", timeoutMs });
  if (r.status !== 200) throw new VendorError(apiHost(v), r.status, `search HTTP ${r.status}`);
  return parseSuggest(v, JSON.parse(r.text));
}

const PRODUCT_QUERY = `query ($handle: String!) {
  product(handle: $handle) {
    id title handle onlineStoreUrl
    featuredImage { url }
    variants(first: 250) { nodes { id title sku price { amount } availableForSale currentlyNotInStock } }
  }
}`;

const numericId = (gid: unknown): string | null => {
  const m = typeof gid === "string" ? /(\d+)$/.exec(gid) : null;
  return m ? m[1] : null;
};

/**
 * In stock = can be bought AND isn't on backorder. `availableForSale` is also true for preorder
 * items (stock 0, selling anyway), which `currentlyNotInStock` flags.
 */
export function variantInStock(n: any): boolean | null {
  if (typeof n?.availableForSale !== "boolean") return null;
  if (!n.availableForSale) return false;
  return n.currentlyNotInStock === true ? false : true;
}

/** Parse a Storefront API `product(handle:)` response. Null when the product doesn't exist. */
export function parseProduct(v: VendorSite, body: unknown, now: number): ProductDto | null {
  const p = (body as any)?.data?.product;
  if (!p || typeof p.title !== "string") return null;
  const variants: VariantDto[] = (p.variants?.nodes ?? []).map((n: any) => ({
    variantId: numericId(n.id),
    sku: typeof n.sku === "string" && n.sku.trim() ? n.sku.trim() : null,
    label: typeof n.title === "string" && n.title !== "Default Title" ? n.title : null,
    priceCents: toCents(n.price?.amount),
    inStock: variantInStock(n),
  }));
  const handle = typeof p.handle === "string" ? p.handle : null;
  const firstSku = variants.find((x) => x.sku)?.sku ?? null;
  return {
    vendorKey: v.key,
    vendorName: v.name,
    handle,
    name: p.title,
    url: handle ? productUrl(v, handle) : (p.onlineStoreUrl ?? null),
    imageUrl: p.featuredImage?.url ?? null,
    variants,
    historyUrl: historyUrl(v.key, firstSku, firstSku ? null : p.title),
    fetchedAt: now,
    stale: false,
  };
}

export async function productShopify(env: Env, cfg: AppConfig | undefined, v: VendorSite, handle: string, timeoutMs?: number): Promise<ProductDto | null> {
  const r = await vendorFetch(env, cfg, `https://${apiHost(v)}/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: "POST",
    body: JSON.stringify({ query: PRODUCT_QUERY, variables: { handle } }),
    headers: { "Content-Type": "application/json" },
    expect: "json",
    timeoutMs,
  });
  if (r.status !== 200) throw new VendorError(apiHost(v), r.status, `product HTTP ${r.status}`);
  return parseProduct(v, JSON.parse(r.text), Date.now());
}

/** Follow one redirect of a known store's short link (andymark.com/am-0028) to its product page. */
export async function resolveShortLink(env: Env, cfg: AppConfig | undefined, url: URL): Promise<URL | null> {
  const r = await vendorFetch(env, cfg, url.toString(), { expect: "html", timeoutMs: 5000 });
  if (r.status >= 300 && r.status < 400 && r.text) return new URL(r.text, url);
  return null;
}
