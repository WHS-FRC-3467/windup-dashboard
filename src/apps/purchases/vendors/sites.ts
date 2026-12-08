/**
 * The FRC vendors Purchases can read directly (docs/PURCHASES_PLAN.md §2), and helpers to tell
 * which vendor a link belongs to. Adding a Shopify vendor is one line here.
 */
import type { VendorInfo, VendorPlatform } from "../types";

export interface VendorSite {
  key: string;
  name: string;
  platform: Exclude<VendorPlatform, "other">;
  /** Host used for API calls (first) and other hosts its links may use. */
  hosts: string[];
  /** VendorDiff's slug for the vendor (history links only; we never fetch VendorDiff). */
  vendordiffSlug: string;
  /** SKU prefixes only this vendor uses ("WCP-"), so typing one switches the store. Case-insensitive. */
  skuPrefixes?: string[];
}

export const VENDORS: readonly VendorSite[] = [
  { key: "andymark", name: "AndyMark", platform: "shopify", hosts: ["andymark.com"], vendordiffSlug: "andymark", skuPrefixes: ["am-"] },
  { key: "armabot", name: "Armabot", platform: "shopify", hosts: ["armabot.com"], vendordiffSlug: "armabot" },
  { key: "ctre", name: "CTRE", platform: "shopify", hosts: ["store.ctr-electronics.com", "ctr-electronics.com"], vendordiffSlug: "ctre" },
  { key: "lastanvil", name: "Last Anvil", platform: "shopify", hosts: ["lastanvil.com"], vendordiffSlug: "lastanvil" },
  { key: "limelight", name: "Limelight", platform: "shopify", hosts: ["limelightvision.io"], vendordiffSlug: "limelight" },
  { key: "rev", name: "REV Robotics", platform: "rev", hosts: ["revrobotics.com"], vendordiffSlug: "rev", skuPrefixes: ["rev-"] },
  { key: "sds", name: "Swerve Drive Specialties", platform: "shopify", hosts: ["swervedrivespecialties.com"], vendordiffSlug: "sds" },
  { key: "swyft", name: "Swyft Robotics", platform: "shopify", hosts: ["shop.swyftrobotics.com", "swyftrobotics.com"], vendordiffSlug: "swyft" },
  { key: "thriftybot", name: "The Thrifty Bot", platform: "shopify", hosts: ["thethriftybot.com"], vendordiffSlug: "thriftybot", skuPrefixes: ["ttb-"] },
  { key: "wcp", name: "WCP", platform: "shopify", hosts: ["wcproducts.com"], vendordiffSlug: "wcp", skuPrefixes: ["wcp-"] },
];

export const VENDORDIFF_URL = "https://public-vendordiff.vercel.app";
/** REV's US product feed (one file, every product; published by REV). */
export const REV_FEED_URL = "https://dashboard.revrobotics.com/feeds/usa/products.json";
export const REV_FEED_HOST = "dashboard.revrobotics.com";

export function vendorByKey(key: string | null | undefined): VendorSite | undefined {
  return key ? VENDORS.find((v) => v.key === key) : undefined;
}

/** The supported vendor a URL belongs to (www. ignored), or undefined. */
export function vendorOfUrl(url: URL): VendorSite | undefined {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return VENDORS.find((v) => v.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
}

export function apiHost(v: VendorSite): string {
  return v.hosts[0];
}

export function storeUrl(v: VendorSite): string {
  return `https://${v.platform === "rev" ? "www.revrobotics.com" : apiHost(v)}`;
}

export function productUrl(v: VendorSite, handle: string): string {
  return `${storeUrl(v)}/products/${encodeURIComponent(handle)}`;
}

/** VendorDiff's search for a part at a vendor (a link for people, never fetched by us). */
export function historyUrl(vendorKey: string, sku: string | null | undefined, name?: string | null): string | null {
  const v = vendorByKey(vendorKey);
  const q = (sku || name || "").trim();
  if (!v || !q) return null;
  return `${VENDORDIFF_URL}/search?${new URLSearchParams({ vendor: v.vendordiffSlug, q })}`;
}

/**
 * Key for a non-supported store: "Home Depot" -> "store:home-depot"; "Amazon", "amazon.com",
 * "www.Amazon.com" -> "store:amazon". It is the older slug (lower case, punctuation to "-") with a
 * leading "www-" and one trailing "-com"/"-net"/"-org"/"-io" taken off. migrations/0022 rewrote the
 * keys stored before with the same two steps in SQL, so keep the two in step.
 */
export function storeKey(name: string): string {
  const k = name
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!k) return "store:other";
  const w = /^www-./.test(k) ? k.slice(4) : k;
  return `store:${/^.+-(com|net|org|io)$/.test(w) ? w.replace(/-(com|net|org|io)$/, "") : w}`;
}

/**
 * A vendor key as stored: a supported vendor's key unchanged, anything else (a store key in any
 * spelling, "store:amazon-com", or a plain store name) as storeKey makes it.
 */
export function canonicalVendorKey(key: string): string {
  const k = key.trim();
  if (vendorByKey(k)) return k;
  return storeKey(k.replace(/^store:/i, ""));
}

/** Vendor key + display name for a supported vendor key or a store name. */
export function resolveVendor(vendorKey: string | undefined | null, storeName: string | undefined | null): { key: string; name: string } | null {
  const v = vendorByKey(vendorKey ?? undefined);
  if (v) return { key: v.key, name: v.name };
  const n = (storeName ?? "").trim();
  if (!n) return null;
  return { key: storeKey(n), name: n.slice(0, 60) };
}

export function vendorInfo(v: VendorSite, available: boolean): VendorInfo {
  return { key: v.key, name: v.name, platform: v.platform, url: storeUrl(v), vendordiffSlug: v.vendordiffSlug, skuPrefixes: v.skuPrefixes ?? [], available };
}

/** Shopify cart permalink that fills the store's cart: https://<store>/cart/<variant>:<qty>,... */
export function cartPermalink(vendorKey: string, lines: Array<{ variantId: string | null; qty: number }>): string | null {
  const v = vendorByKey(vendorKey);
  if (!v || v.platform !== "shopify" || !lines.length) return null;
  if (lines.some((l) => !l.variantId || !/^\d+$/.test(l.variantId))) return null;
  // Same variant twice (two requests): add the quantities.
  const qty = new Map<string, number>();
  for (const l of lines) qty.set(l.variantId!, (qty.get(l.variantId!) ?? 0) + l.qty);
  return `${storeUrl(v)}/cart/${[...qty].map(([id, q]) => `${id}:${q}`).join(",")}`;
}
