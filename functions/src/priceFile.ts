/**
 * Weekly store price files: a JSON dump of a few stores' weekly ads (H-E-B, Brookshire Brothers,
 * Lowe's Market so far) that the owner's own bot reads from the stores' websites each week.
 * Each Wednesday the bot overwrites grocery_deals_latest.json in a Google Drive folder shared with
 * the Firebase service account, and a weekly GitHub Actions run loads it (cli-price-drive.ts,
 * collect-price-file.yml). By hand, a file can be uploaded at chuckwagon-ebbcc.web.app/prices
 * (hosting/prices.html -> importPrices in index.ts, with a private upload code).
 * The files are never committed: the repo is public and this is scraped data.
 *
 * Better sources always win. The file only fills gaps:
 *   - Chains with a real API (Kroger, Walmart, Sam's Club) are skipped.
 *   - A store we already load from a feed (H-E-B and Lowe's Market from Flipp) keeps its deals.
 *     The file adds only items that store doesn't have yet. When the feed is late, that's all of them.
 *     If the feed loads later, its items replace the file's (same flipp ids) on their own.
 *   - A store nothing else covers (Brookshire Brothers) gets its deals from the file alone.
 * Deals from the file are saved with source "price-file". Each import replaces the previous
 * file's deals for that store; collectors leave them alone.
 *
 * Beta only: these prices are read from store websites, which their terms may not allow.
 * Before a paid launch this needs a licensed data source.
 */
import { createHash } from "node:crypto";
import { FieldValue, Firestore, Timestamp } from "firebase-admin/firestore";
import type { Category } from "./config";
import type { Deal } from "./collectKroger";
import { categorize } from "./collectHeb";
import { adCategory } from "./collectFlippAds";
import { words } from "./priceBook";
import { withStockUp } from "./stockUp";
import { clipWhere } from "./coupons";

export const PRICE_FILE = "price-file" as const;
/** Caps so a broken file can't flood Firestore. */
const MAX_STORES = 30;
const MAX_DEALS_PER_STORE = 1500;
const MAX_COUPONS_PER_STORE = 3000;

// ---------- The file ----------

export interface FileDeal {
  item: string;
  brand?: string | null;
  size?: string | null;
  sale_price?: string | null;
  regular_price?: string | null;
  unit_price?: string | null;
  deal_type?: string | null;
  limits_or_conditions?: string | null;
  category?: string | null;
  valid_through?: string | null;
  source_url?: string | null;
  /** True when the price needs a digital coupon clipped in the store's app. */
  digital_coupon?: boolean | null;
}

/** One of a store's digital coupons (H-E-B's full coupon list), separate from the ad's deals. */
export interface FileCoupon {
  coupon_id?: string | null;
  offer_text?: string | null;
  product?: string | null;
  brand?: string | null;
  /** "$2 off", "$1 off 2", "25% off" */
  amount_off?: string | null;
  min_quantity?: string | null;
  limit?: string | null;
  /** "12/24/2026" */
  expires?: string | null;
  source_url?: string | null;
}

export interface FileStore {
  name: string;
  location?: string;
  address?: string;
  store_id?: string;
  phone?: string;
  ad_valid_from?: string;
  ad_valid_to?: string;
  /** Optional: the bot can add a map position; otherwise we look the address up. */
  lat?: number;
  lng?: number;
  deals: FileDeal[];
  digital_coupons?: FileCoupon[];
}

export interface PriceFile {
  generated_at: string;
  stores: FileStore[];
}

/** Throws with a plain message when the file isn't the expected shape. */
export function checkPriceFile(data: unknown): PriceFile {
  const f = data as PriceFile;
  if (!f || typeof f !== "object" || !Array.isArray(f.stores)) throw new Error('Not a price file: no "stores" list');
  if (typeof f.generated_at !== "string" || Number.isNaN(Date.parse(f.generated_at))) {
    throw new Error('Not a price file: "generated_at" is missing or not a date');
  }
  if (f.stores.length > MAX_STORES) throw new Error(`Too many stores (${f.stores.length}, max ${MAX_STORES})`);
  for (const s of f.stores) {
    if (typeof s?.name !== "string" || !s.name.trim()) throw new Error("A store has no name");
    if (!Array.isArray(s.deals)) throw new Error(`${s.name}: no "deals" list`);
    if (s.deals.length > MAX_DEALS_PER_STORE) throw new Error(`${s.name}: too many deals (${s.deals.length})`);
    if (s.digital_coupons !== undefined && !Array.isArray(s.digital_coupons)) throw new Error(`${s.name}: "digital_coupons" isn't a list`);
    if ((s.digital_coupons?.length ?? 0) > MAX_COUPONS_PER_STORE) throw new Error(`${s.name}: too many coupons (${s.digital_coupons!.length})`);
  }
  return f;
}

// ---------- Chains ----------

/** Chains we get from an API. The file never touches them. */
const API_CHAINS = /kroger|walmart|sam'?s club/i;

/** Our store id prefix for a chain (same as the Flipp collectors and shopper scans use). */
export function chainKey(chain: string): string {
  const l = chain.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (l === "heb") return "heb";
  if (l.startsWith("lowesmarket")) return "lowesmarket";
  return l.slice(0, 30);
}

/** Tidy chain name for the store list. */
function chainName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, 40);
}

// ---------- Prices ----------

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface ParsedPrice {
  /** Price each (or per lb), or null when the text isn't a plain price ("Buy one, get one free"). */
  price: number | null;
  perLb: boolean;
  /** "4 for $3" when the price is a multi-buy. */
  multi: string | null;
}

/**
 * Reads ad price text: "$1.48/lb", "$7.99", "4/$3", "2/88¢", "69¢", "$2.50 ea".
 * Anything else ("SAVE $2 with yellow coupon") gives a null price.
 */
export function parsePrice(text: string | null | undefined): ParsedPrice {
  const none: ParsedPrice = { price: null, perLb: false, multi: null };
  if (!text) return none;
  const t = text.replace(/\s+/g, " ").trim();
  const perLb = /(\/|\bper\s*)\s*lb\.?$/i.test(t);
  const body = t.replace(/\s*(\/|\bper\s*)\s*lb\.?$/i, "").replace(/\s*(ea\.?|each)$/i, "").trim();
  const money = (s: string): number | null => {
    let m = s.match(/^\$\s*(\d{1,4}(?:\.\d{1,2})?)$/);
    if (m) return Number(m[1]);
    m = s.match(/^(\d{1,3})\s*¢$/);
    if (m) return Number(m[1]) / 100;
    return null;
  };
  const multi = body.match(/^(\d{1,2})\s*(?:\/|for)\s*(\$\s*\d{1,4}(?:\.\d{1,2})?|\d{1,3}\s*¢)$/i);
  if (multi) {
    const count = Number(multi[1]);
    const total = money(multi[2].replace(/\s+/g, ""));
    if (!count || total === null) return none;
    return { price: round2(total / count), perLb, multi: `${count} for ${multi[2].replace(/\s+/g, "")}` };
  }
  const single = money(body);
  if (single === null) return none;
  return { price: single, perLb, multi: null };
}

/** A price that can't be right (a misread) is dropped, so it can't add $900 to a plan. */
function sane(p: ParsedPrice): ParsedPrice {
  if (p.price === null) return p;
  const max = p.perLb ? 60 : 300;
  return p.price > 0 && p.price <= max ? p : { ...p, price: null };
}

// ---------- Deals ----------

/** Condition notes from the bot that only describe where it read the item, not the deal. */
const BOT_NOTES = /^(listed (in|on)|the official|same official|captured|no shorter|official digital|heb\.com card badge)/i;

function promoText(d: FileDeal, sale: ParsedPrice, clip: string): string | null {
  const parts: string[] = [];
  if (sale.multi) parts.push(sale.multi);
  if (sale.price === null && d.sale_price) parts.push(d.sale_price);
  for (const c of (d.limits_or_conditions ?? "").split(/;\s*/)) {
    const s = c.replace(/\s+/g, " ").trim();
    if (s && !BOT_NOTES.test(s)) parts.push(s.replace(/[.)]$/, ""));
  }
  // Coupon deals always say so, which is also how Compare prices finds them (coupons.ts).
  if (d.digital_coupon && !parts.some((p) => /clip/i.test(p))) parts.push(`Digital coupon. ${clip}`);
  const text = parts.join(". ").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 240) : null;
}

/** Things in H-E-B's coupon list that the ad word lists don't know aren't food. */
const COUPON_NON_FOOD = /ninja|air fryer|blender|kitchen system|appliance|playset|\btoys?\b|storage set|containers?\b|rubbermaid|ziploc|cat treats|dog treats|cat |dog |pet |litter|diaper|wipes|lubricant|first response|pregnancy|vitamin|supplement|medicine|allergy|pain relie|razor|cosmetic|makeup|nail|fabric|laundry|bleach|cleaning|paper towel|bath tissue|toilet paper|candle|battery|batteries/i;

/** "$2 off" -> 2. Coupons that need more than one item ("$1 off 2") or are a percent give null. */
export function amountOff(text: string | null | undefined, minQuantity?: string | null): number | null {
  if (!text || (minQuantity && Number(minQuantity) > 1)) return null;
  const m = text.trim().match(/^\$\s*(\d{1,3}(?:\.\d{1,2})?)\s*off$/i);
  return m ? Number(m[1]) : null;
}

/** "12/24/2026" -> "2026-12-24", or null. */
function usDate(text: string | null | undefined): string | null {
  const m = text?.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : null;
}

/**
 * A store's digital coupon list as deals with no price (they're "Save $2 on ..." offers).
 * They show in the store's deal list and in Compare prices, never in meal plans (plan.ts).
 */
export function couponDeals(s: FileStore, storeId: string, chain: string, today: string, now: Timestamp): Deal[] {
  const clip = clipWhere(chain);
  const out = new Map<string, Deal>();
  for (const c of s.digital_coupons ?? []) {
    const offer = (c.offer_text || c.product || "").replace(/\s+/g, " ").trim();
    if (!offer) continue;
    const validTo = usDate(c.expires) ?? (s.ad_valid_to ?? "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(validTo) && validTo < today) continue;
    // Basket coupons ("$10 off when you buy $40") don't take that much off one item.
    const savings = /when you buy|basket|retail \$|\bbuy\b/i.test(offer) ? null : amountOff(c.amount_off, c.min_quantity);
    const id = String(c.coupon_id ?? "").replace(/[^\w-]/g, "").slice(0, 40) ||
      createHash("sha1").update(offer.toLowerCase()).digest("hex").slice(0, 16);
    const promo = [offer, c.limit, `Digital coupon. ${clip}`].filter(Boolean).join(". ").replace(/\.\./g, ".").slice(0, 240);
    out.set(id, {
      storeId,
      chain,
      productId: `zcoupon-${id}`,
      name: offer.slice(0, 140),
      brand: c.brand?.trim() || null,
      size: null,
      soldBy: "UNIT",
      category: COUPON_NON_FOOD.test(offer) ? "household" : adCategory(offer, categorize(offer)),
      krogerCategories: [],
      imageUrl: null,
      regularPrice: null,
      salePrice: null,
      savings,
      pctOff: 0,
      promo,
      ...(validTo ? { validTo } : {}),
      source: PRICE_FILE,
      fetchedAt: now,
    });
  }
  return [...out.values()];
}

/** Our category: non-food never reaches meal plans; the file's own aisle is used when it's one of ours. */
function dealCategory(d: FileDeal): Category {
  const text = `${d.item} ${d.size ?? ""}`;
  const fromFile = (d.category ?? "").toLowerCase().trim();
  const direct: Record<string, Category> = {
    produce: "produce", dairy: "dairy", frozen: "frozen", bakery: "bakery", meat: "meat", seafood: "seafood",
  };
  const guess = direct[fromFile] ?? categorize(text);
  return adCategory(text, guess);
}

/** The Flipp item id when the bot read the item from Flipp, so it matches the Flipp collector's deal. */
function flippId(url: string | null | undefined): string | null {
  const m = url?.match(/flipp\/items\/(\d+)/);
  return m ? `flipp-${m[1]}` : null;
}

export function nameKey(name: string, size?: string | null): string {
  return [...words(name), "|", ...words(size ?? "")].join(" ");
}

function fileProductId(d: FileDeal): string {
  const hash = createHash("sha1").update(nameKey(d.item, d.size)).digest("hex").slice(0, 16);
  return `file-${hash}`;
}

/** Deals from one store in the file, still running on `today`, with duplicates removed. */
export function toDeals(s: FileStore, storeId: string, chain: string, today: string, now: Timestamp): Deal[] {
  const out = new Map<string, Deal>();
  // Aisle listings first, so a tie keeps the aisle's category over "digital coupons".
  const listed = [...s.deals].sort((a, b) => Number(/coupon/i.test(a?.category ?? "")) - Number(/coupon/i.test(b?.category ?? "")));
  for (const d of listed) {
    if (typeof d?.item !== "string" || !d.item.trim()) continue;
    const validTo = (d.valid_through || s.ad_valid_to || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(validTo) && validTo < today) continue;
    const sale = sane(parsePrice(d.sale_price));
    const unit = sane(parsePrice(d.unit_price));
    const regular = sane(parsePrice(d.regular_price));
    const promo = promoText(d, sale, clipWhere(chain));
    // Banners and tiles with no price and no words are useless.
    if (sale.price === null && !promo) continue;
    const regularPrice = regular.price !== null && sale.price !== null && regular.price > sale.price ? regular.price : null;
    const savings = regularPrice !== null ? round2(regularPrice - sale.price!) : null;
    const deal: Deal = {
      storeId,
      chain,
      // Priceless coupons get a "z" id: deals with the same % off list in id order, so this keeps
      // hundreds of "Save $1" coupons behind the ad's real prices in the app's deal list.
      productId: flippId(d.source_url) ?? `${sale.price === null ? "z" : ""}${fileProductId(d)}`,
      name: d.item.replace(/\s+/g, " ").trim().slice(0, 140),
      brand: d.brand?.replace(/\s+/g, " ").trim() || null,
      size: d.size?.replace(/\s+/g, " ").trim().slice(0, 140) || null,
      soldBy: sale.perLb || (sale.price === null && unit.perLb) ? "WEIGHT" : "UNIT",
      category: dealCategory(d),
      krogerCategories: [],
      imageUrl: null,
      regularPrice,
      salePrice: sale.price,
      savings,
      pctOff: regularPrice !== null && savings !== null ? Math.round((savings / regularPrice) * 100) : 0,
      promo,
      ...(validTo ? { validTo } : {}),
      source: PRICE_FILE,
      fetchedAt: now,
    };
    // The same item can be listed twice (in its aisle and again under "Digital coupons", or as
    // a 3-day sale and a multi-buy). Keep the lower price; on a tie, the first (aisle) listing.
    const k = deal.productId;
    const had = out.get(k);
    if (!had || (deal.salePrice !== null && (had.salePrice === null || deal.salePrice < had.salePrice))) {
      out.set(k, withStockUp(deal));
    }
  }
  return [...out.values()];
}

// ---------- Stores ----------

export function zipOf(s: FileStore): string | null {
  const m = `${s.address ?? ""} ${s.location ?? ""}`.match(/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/);
  return m ? m[1] : null;
}

/** Splits "801 S. McCarty, Eagle Lake, TX 77434" into its parts. */
function addressParts(s: FileStore, zip: string) {
  const parts = (s.address ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const stateZip = parts.length >= 3 ? parts[parts.length - 1] : "";
  const state = stateZip.match(/\b([A-Z]{2})\b/)?.[1];
  return {
    addressLine1: parts[0] ?? "Weekly ad",
    city: parts.length >= 3 ? parts[parts.length - 2] : (s.location?.split(",")[0]?.trim() || `near ${zip}`),
    ...(state ? { state } : {}),
    zipCode: zip,
  };
}

/** Map position from the free US Census geocoder, or null. Only used once, when a store is first added. */
async function geocode(address: string): Promise<{ lat: number; lng: number } | null> {
  try {
    const url = `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=${encodeURIComponent(address)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: { addressMatches?: { coordinates: { x: number; y: number } }[] } };
    const c = body.result?.addressMatches?.[0]?.coordinates;
    return c ? { lat: Math.round(c.y * 1e4) / 1e4, lng: Math.round(c.x * 1e4) / 1e4 } : null;
  } catch {
    return null;
  }
}

export interface StoreResult {
  name: string;
  /** Where the deals went, or why the store was skipped. */
  storeId: string | null;
  skipped?: string;
  /** "new" store from the file, or an existing store the file only fills in. */
  mode?: "own" | "fill";
  inFile: number;
  added: number;
  /** Already in the store from a better source. */
  alreadyThere: number;
  removed: number;
  sample: Deal[];
}

/**
 * Loads a price file. homeZip is the main area: a chain we already load near it (H-E-B, Lowe's
 * Market) takes the file's items for that chain. With write false it's a check: Firestore is only
 * read, to show what would load. With db null too, nothing is read, and every store is shown as
 * if nothing else covered it.
 */
export async function importPriceFile(db: Firestore | null, file: PriceFile, homeZip: string, fileName: string, write = true) {
  const now = Timestamp.now();
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const results: StoreResult[] = [];

  for (const s of file.stores) {
    const chain = chainName(s.name);
    const base: StoreResult = { name: `${chain}${s.location ? `, ${s.location}` : ""}`, storeId: null, inFile: s.deals.length + (s.digital_coupons?.length ?? 0), added: 0, alreadyThere: 0, removed: 0, sample: [] };
    if (API_CHAINS.test(chain)) {
      results.push({ ...base, skipped: "we get this chain's prices from its own API" });
      continue;
    }
    if (s.ad_valid_to && s.ad_valid_to.slice(0, 10) < today) {
      results.push({ ...base, skipped: `this ad ended ${s.ad_valid_to}` });
      continue;
    }
    const zip = zipOf(s);
    if (!zip) {
      results.push({ ...base, skipped: "no ZIP code in the store's address" });
      continue;
    }
    const key = chainKey(chain);

    // An existing store of this chain here or in the home area (following dealsFrom to the store
    // that holds the deals). Otherwise the file's store becomes a new store.
    let target = `${key}-${zip}`;
    let existing = false;
    if (db) {
      for (const id of [...new Set([`${key}-${zip}`, `${key}-${homeZip}`])]) {
        const doc = await db.doc(`stores/${id}`).get();
        if (!doc.exists) continue;
        target = (doc.get("dealsFrom") as string | undefined) ?? id;
        existing = (doc.get("source") as string | undefined) !== PRICE_FILE;
        break;
      }
    }

    let deals = [...toDeals(s, target, chain, today, now), ...couponDeals(s, target, chain, today, now)];
    const result: StoreResult = { ...base, storeId: target, mode: existing ? "fill" : "own" };

    if (db) {
      // Items the store already has from a better source stay as they are.
      const current = await db.collection("deals").where("storeId", "==", target).get();
      const better = current.docs.filter((d) => d.get("source") !== PRICE_FILE);
      const haveIds = new Set(better.map((d) => String(d.get("productId"))));
      const haveNames = new Set(better.map((d) => nameKey(String(d.get("name") ?? ""))));
      const before = deals.length;
      deals = deals.filter((d) => !haveIds.has(d.productId) && !haveNames.has(nameKey(d.name)));
      result.alreadyThere = before - deals.length;
      const keep = new Set(deals.map((d) => d.productId));
      const old = current.docs.filter((d) => d.get("source") === PRICE_FILE && !keep.has(String(d.get("productId"))));
      result.removed = old.length;
      result.added = deals.length;
      result.sample = deals;
      results.push(result);
      if (!write) continue;

      const writer = db.bulkWriter();
      if (!existing) {
        const addr = addressParts(s, zip);
        const geo =
          typeof s.lat === "number" && typeof s.lng === "number"
            ? { lat: s.lat, lng: s.lng }
            : ((await db.doc(`stores/${target}`).get()).get("geo") as { lat: number; lng: number } | undefined) ??
              (s.address ? await geocode(s.address) : null);
        writer.set(db.doc(`stores/${target}`), {
          chain,
          name: chain,
          address: addr,
          zip,
          // Shown to shoppers in these ZIPs when there's no map position to measure from.
          areaZips: [...new Set([zip, homeZip])],
          ...(geo ? { geo } : {}),
          ...(s.store_id ? { storeNumber: String(s.store_id).slice(0, 20) } : {}),
          ...(s.phone ? { phone: String(s.phone).slice(0, 30) } : {}),
          source: PRICE_FILE,
          dealsFrom: FieldValue.delete(),
          everydayFrom: FieldValue.delete(),
          pricesNote: FieldValue.delete(),
          updatedAt: now,
        }, { merge: true });
      }
      for (const d of deals) writer.set(db.doc(`deals/${target}_${d.productId}`), d);
      await writer.flush();
      // Last week's file deals for this store that this file doesn't have.
      old.forEach((d) => writer.delete(d.ref));
      await writer.close();
      continue;
    }
    result.added = deals.length;
    result.sample = deals;
    results.push(result);
  }

  if (db && write) {
    await db.collection("runs").add({
      type: PRICE_FILE,
      file: fileName,
      generatedAt: file.generated_at,
      at: now,
      stores: results.map(({ sample: _s, ...r }) => r),
    });
    await db.doc("collectors/price-file").set({ file: fileName, generatedAt: file.generated_at, at: now });
  }
  return results;
}

/** The newest file already loaded, so an older file isn't loaded over it by mistake. */
export async function lastImported(db: Firestore): Promise<{ file: string; generatedAt: string } | null> {
  const doc = await db.doc("collectors/price-file").get();
  return doc.exists ? { file: String(doc.get("file")), generatedAt: String(doc.get("generatedAt")) } : null;
}

/** Plain-text report of an import, for the upload page and the command line. */
export function summarize(results: StoreResult[], fileName: string, generatedAt: string, dryRun: boolean, maxItems = 40): string {
  const out: string[] = [`File: ${fileName}, made ${generatedAt}${dryRun ? " (check only, nothing saved)" : ""}`, ""];
  for (const r of results) {
    if (r.skipped) {
      out.push(`## ${r.name}: skipped, ${r.skipped}`, "");
      continue;
    }
    const how = r.mode === "fill" ? "fills gaps in a store we already load" : "its own store";
    out.push(`## ${r.name} -> stores/${r.storeId} (${how})`);
    out.push(`   ${r.inFile} in file, ${r.added} ${dryRun ? "to save" : "saved"}, ${r.alreadyThere} already there from a better source, ${r.removed} old file deals removed`);
    for (const d of r.sample.slice(0, maxItems)) {
      const price = d.salePrice !== null ? `$${d.salePrice.toFixed(2)}${d.soldBy === "WEIGHT" ? "/lb" : ""}` : "promo";
      out.push(`    ${d.category.padEnd(9)} ${price.padEnd(9)} ${d.name}${d.promo ? `  [${d.promo.slice(0, 70)}]` : ""}`);
    }
    if (r.sample.length > maxItems) out.push(`    ... and ${r.sample.length - maxItems} more`);
    out.push("");
  }
  return out.join("\n");
}
