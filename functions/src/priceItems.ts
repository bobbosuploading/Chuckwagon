/**
 * Prices the grocery list items that aren't on sale, from the store's price book.
 *
 * A word-match shortlist finds candidate products, then one small Haiku call picks the
 * right product and how many to buy (the shortlist alone can't tell "garlic" from
 * "garlic bread"). Prices always come from our data; the model only picks.
 */
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { loadPriceBook, PriceBookItem, shortlist } from "./priceBook";

export const MATCH_MODEL = "claude-haiku-5-5";

export interface ItemToPrice {
  item: string;
  quantityNote: string;
  buyCount: number;
  storeId: string;
}

export interface ItemPrice {
  product: string;
  size: string | null;
  /** Price per package, or per lb when perLb. */
  unitPrice: number;
  /** The everyday price, ignoring any promo the price book has. */
  regularUnitPrice: number;
  perLb: boolean;
  /** Packages to buy, or pounds when perLb. */
  quantity: number;
  lineTotal: number;
  /** "store": this store's own prices. "receipt": a shopper's receipt from this store.
   *  "nearby": the same chain's price at the store this one shares prices with (regions.ts).
   *  "estimate": no price for this chain, so a Kroger price stands in. */
  source: "store" | "receipt" | "nearby" | "estimate";
  /** The price is this week's ad price (Compare prices only). */
  onAd?: boolean;
}

/**
 * A store's current weekly-ad prices as price book items, for stores whose ads list prices
 * but that have no everyday price book (H-E-B and Lowe's Market ads, the weekly price file).
 * Kroger's sale prices are already promos in its price book, so they're left out here.
 */
async function loadAdPrices(db: Firestore, dealStoreId: string): Promise<(PriceBookItem & { ad: true })[]> {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const snap = await db.collection("deals").where("storeId", "==", dealStoreId).get();
  const out: (PriceBookItem & { ad: true })[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    const sale = d.salePrice as number | null;
    if (!(typeof sale === "number" && sale > 0) || d.source === "kroger-api") continue;
    const validTo = String(d.validTo ?? "").slice(0, 10);
    if (validTo && validTo < today) continue;
    const regular = typeof d.regularPrice === "number" && d.regularPrice > sale ? (d.regularPrice as number) : sale;
    out.push({
      name: String(d.name),
      size: (d.size as string | null) ?? null,
      price: regular,
      promo: sale,
      soldBy: d.soldBy === "WEIGHT" ? "WEIGHT" : "UNIT",
      category: (d.category as PriceBookItem["category"]) ?? null,
      source: "weekly-ad",
      seenAt: today,
      ad: true,
    });
  }
  return out;
}

const PickSchema = z.object({
  picks: z.array(
    z.object({
      item: z.number().int().describe("The ITEM number"),
      choice: z.string().nullable().describe("Letter of the matching product, or null if none fits"),
      quantity: z
        .number()
        .describe("Packages to buy; for a per-lb product, pounds to buy"),
    })
  ),
});

const SYSTEM = `You match grocery list items to store products so they can be priced.
For each ITEM, pick the product letter that a shopper would actually buy for it: the same food in a sensible
form and size, usually the cheapest plain or store-brand choice. Never pick a different food that merely
shares a word ("garlic" is not "garlic bread"; "chicken broth" is not "chicken"). Use null if nothing fits.
quantity: how many packages cover the NEED, or for a product priced per lb, the pounds to buy.`;

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function priceRegularItems(
  db: Firestore,
  anthropic: Anthropic,
  items: ItemToPrice[],
  /** False: only each store's own (or price-region) prices, never a Kroger stand-in. */
  allowEstimate = true,
  /** Also price from the store's current weekly-ad deals (Compare prices). */
  withAdDeals = false
): Promise<{ prices: (ItemPrice | null)[]; inputTokens: number; outputTokens: number }> {
  const none = { prices: items.map(() => null), inputTokens: 0, outputTokens: 0 };
  if (items.length === 0) return none;

  // Each store's own prices (collector + receipts). When a store has no match for an item
  // (no collector for that chain, or the item isn't in its book yet), a Kroger price stands
  // in as an estimate.
  // A store in a price region also uses its source store's book (stores/{id}.everydayFrom, see
  // regions.ts). Its own receipts come first, so a shopper's real prices win.
  const books = new Map<string, PriceBookItem[]>();
  for (const id of new Set(items.map((i) => i.storeId))) {
    const own = await loadPriceBook(db, id);
    const store = await db.doc(`stores/${id}`).get();
    const from = store.get("everydayFrom") as string | undefined;
    const shared = from && from !== id ? (await loadPriceBook(db, from)).map((p) => ({ ...p, shared: true })) : [];
    const ads = withAdDeals ? await loadAdPrices(db, (store.get("dealsFrom") as string | undefined) ?? id) : [];
    books.set(id, [...own, ...shared, ...ads]);
  }
  const own = items.map((it) => shortlist(it.item, books.get(it.storeId) ?? []));
  let fallback: PriceBookItem[] = [];
  if (allowEstimate && own.some((c, i) => c.length === 0 && !items[i].storeId.startsWith("kroger-"))) {
    const kroger = await db
      .collection("priceBooks")
      .where(FieldPath.documentId(), ">=", "kroger-")
      .where(FieldPath.documentId(), "<", "kroger.")
      .limit(1)
      .get();
    fallback = (kroger.docs[0]?.get("items") as PriceBookItem[] | undefined) ?? [];
  }

  const letters = "abcdefgh";
  const options: { candidates: PriceBookItem[]; estimate: boolean }[] = items.map((it, i) => {
    if (own[i].length || it.storeId.startsWith("kroger-") || !allowEstimate) return { candidates: own[i], estimate: false };
    return { candidates: shortlist(it.item, fallback), estimate: true };
  });
  if (options.every((o) => o.candidates.length === 0)) return none;

  const lines: string[] = [];
  items.forEach((it, i) => {
    const c = options[i].candidates;
    if (!c.length) return;
    lines.push(`ITEM ${i + 1}: ${it.item} | NEED: ${it.quantityNote} (planner said buy ${it.buyCount})`);
    c.forEach((p, j) => {
      const per = p.soldBy === "WEIGHT" ? "per lb" : "each";
      lines.push(`  ${letters[j]}) ${p.name}${p.size ? ` | ${p.size}` : ""} | $${(p.promo ?? p.price).toFixed(2)} ${per}`);
    });
  });

  const response = await anthropic.beta.messages.parse({
    model: MATCH_MODEL,
    max_tokens: 4000,
    output_config: { format: betaZodOutputFormat(PickSchema) },
    system: SYSTEM,
    messages: [{ role: "user", content: lines.join("\n") }],
  });
  const parsed = response.parsed_output;
  const usage = { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
  if (!parsed) return { ...none, ...usage };

  const prices: (ItemPrice | null)[] = items.map(() => null);
  for (const pick of parsed.picks) {
    const i = pick.item - 1;
    const opt = options[i];
    if (!opt || !pick.choice) continue;
    const p = opt.candidates[letters.indexOf(pick.choice.trim().toLowerCase())];
    if (!p) continue;
    const perLb = p.soldBy === "WEIGHT";
    // Guard against silly quantities: at least one package, at most 20 (or 0.25 to 20 lb).
    const quantity = perLb
      ? Math.min(Math.max(round2(pick.quantity), 0.25), 20)
      : Math.min(Math.max(Math.round(pick.quantity), 1), 20);
    const unitPrice = p.promo ?? p.price;
    const fromAd = (p as PriceBookItem & { ad?: boolean }).ad === true;
    prices[i] = {
      ...(fromAd ? { onAd: true } : {}),
      product: p.name,
      size: p.size,
      unitPrice,
      regularUnitPrice: p.price,
      perLb,
      quantity,
      lineTotal: round2(unitPrice * quantity),
      source: opt.estimate
        ? "estimate"
        : (p as PriceBookItem & { shared?: boolean }).shared
          ? "nearby"
          : p.source === "receipt" ? "receipt" : "store",
    };
  }
  return { prices, ...usage };
}
