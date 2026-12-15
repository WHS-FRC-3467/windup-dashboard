/**
 * Other stores (Amazon, Home Depot, McMaster, ...): one best-effort read of a pasted product link
 * for its standard `og:` and JSON-LD product tags. Many big stores block bots; then the requester
 * types the name and price. Never retried.
 */
import type { Env } from "../../../env";
import type { AppConfig } from "../../../config/schema";
import { vendorFetch } from "./fetcher";
import { toCents } from "./shopify";

/** Friendly store names for common hosts. */
const STORE_NAMES: Record<string, string> = {
  "amazon.com": "Amazon",
  "homedepot.com": "Home Depot",
  "lowes.com": "Lowe's",
  "mcmaster.com": "McMaster-Carr",
  "digikey.com": "DigiKey",
  "mouser.com": "Mouser",
  "walmart.com": "Walmart",
  "harborfreight.com": "Harbor Freight",
  "acehardware.com": "Ace Hardware",
  "grainger.com": "Grainger",
  "sendcutsend.com": "SendCutSend",
  "onlinemetals.com": "OnlineMetals",
  "vexrobotics.com": "VEX Robotics",
  "gobilda.com": "goBILDA",
  "servocity.com": "ServoCity",
  "studica.com": "Studica",
  "playingwithfusion.com": "Playing With Fusion",
  "redux-robotics.com": "Redux Robotics",
  "reduxrobotics.com": "Redux Robotics",
};

export function storeNameForHost(host: string): string {
  const h = host.toLowerCase().replace(/^www\./, "").replace(/^smile\./, "");
  for (const [k, v] of Object.entries(STORE_NAMES)) if (h === k || h.endsWith(`.${k}`)) return v;
  const base = h.split(".").slice(-2, -1)[0] ?? h;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/** Only public http(s) hostnames (no IPs, localhost or single-label names). */
export function isPublicUrl(u: URL): boolean {
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (/^\d+(\.\d+){3}$/.test(h) || h.includes(":") || h.startsWith("[")) return false;
  return true;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

/** Decode HTML entities in one pass, so "&amp;lt;" becomes "&lt;", not "<". */
const decode = (s: string) =>
  s
    .replace(/&(?:#(\d+)|(amp|quot|apos|lt|gt));/g, (_, n: string | undefined, name: string | undefined) =>
      n !== undefined ? String.fromCharCode(Number(n)) : NAMED_ENTITIES[name!],
    )
    .trim();

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function meta(html: string, prop: string): string | null {
  const re = new RegExp(`<meta[^>]+(?:property|name)=["']${escapeRegExp(prop)}["'][^>]*>`, "i");
  const tag = re.exec(html)?.[0];
  const content = tag ? /content=["']([^"']*)["']/i.exec(tag)?.[1] : null;
  return content ? decode(content) : null;
}

/** Name, price and image from a product page's JSON-LD and og: tags. */
export function parseProductPage(html: string): { name: string | null; priceCents: number | null; imageUrl: string | null } {
  let name: string | null = null;
  let priceCents: number | null = null;
  let imageUrl: string | null = null;
  const blocks = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const b of blocks) {
    let data: unknown;
    try {
      data = JSON.parse(b[1].trim());
    } catch {
      continue;
    }
    const stack: unknown[] = [data];
    while (stack.length) {
      const x = stack.pop() as any;
      if (!x || typeof x !== "object") continue;
      if (Array.isArray(x)) {
        stack.push(...x);
        continue;
      }
      if (x["@graph"]) stack.push(x["@graph"]);
      const type = [].concat(x["@type"] ?? []).map(String);
      if (type.includes("Product")) {
        name ??= typeof x.name === "string" ? decode(x.name) : null;
        const img = Array.isArray(x.image) ? x.image[0] : x.image;
        imageUrl ??= typeof img === "string" ? img : typeof img?.url === "string" ? img.url : null;
        const offers = [].concat(x.offers ?? []) as any[];
        for (const o of offers) {
          priceCents ??= toCents(o?.price ?? o?.lowPrice ?? o?.priceSpecification?.price);
        }
      }
    }
  }
  name ??= meta(html, "og:title") ?? (/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ? decode(/<title[^>]*>([^<]*)<\/title>/i.exec(html)![1]) : null);
  priceCents ??= toCents(meta(html, "product:price:amount") ?? meta(html, "og:price:amount"));
  imageUrl ??= meta(html, "og:image");
  return { name: name ? name.slice(0, 200) : null, priceCents, imageUrl };
}

export async function readOtherStore(env: Env, cfg: AppConfig | undefined, url: URL): Promise<{ name: string | null; priceCents: number | null; imageUrl: string | null } | null> {
  if (!isPublicUrl(url)) return null;
  try {
    const r = await vendorFetch(env, cfg, url.toString(), { expect: "html", timeoutMs: 6000 });
    if (r.status !== 200 || !r.text) return null;
    return parseProductPage(r.text.slice(0, 1_500_000));
  } catch {
    return null; // blocked, busy or failed: the requester fills it in
  }
}
