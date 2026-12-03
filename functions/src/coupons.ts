/**
 * Digital coupons for "Compare prices": matches shopping list items to the coupons a store has
 * this week (H-E-B's digital coupons from the weekly price file, "yellow coupon" ad items, and
 * any other deal whose ad text says to clip a coupon), so the list can say "H-E-B: Save $1,
 * clip it in the H-E-B app".
 *
 * Most coupons have no price ("Save $1 on Colgate"), so they can't price an item on their own.
 * When the store has a price for the item and the coupon is a plain "Save $X", the app also
 * shows the price after the coupon. Totals stay at shelf prices, since coupons must be clipped.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { shortlist, type PriceBookItem } from "./priceBook";
import { MATCH_MODEL } from "./priceItems";

export interface StoreCoupon {
  name: string;
  /** The ad or coupon text, e.g. "SAVE $2 with yellow coupon in-store or online". */
  text: string;
  /** Dollars off one item, when the coupon is a plain "Save $X" with no conditions. */
  savings: number | null;
}

export interface CouponMatch extends StoreCoupon {
  storeId: string;
  /** Where to clip it, e.g. "Clip it in the H-E-B app or on heb.com". */
  clip: string;
}

const COUPON = /coupon|clip|digital/i;
/** Coupons with conditions ("when you buy 2", "$5 off your basket") don't take a flat amount off one item. */
const CONDITIONS = /when you buy|off your basket|buy \w+|get \w+ free|\bfree\b|\d+\s*%|per\s*lb|\/\s*lb/i;

/** "Save $2", "save 50¢" -> dollars, only for coupons with no conditions. */
export function couponSavings(text: string): number | null {
  if (CONDITIONS.test(text)) return null;
  const dollars = text.match(/save\s*(?:up to\s*)?\$\s*(\d{1,2}(?:\.\d{1,2})?)/i);
  if (dollars && !/up to/i.test(dollars[0])) return Number(dollars[1]);
  const cents = text.match(/save\s*(\d{1,2})\s*¢/i);
  return cents ? Number(cents[1]) / 100 : null;
}

/** Where shoppers clip a chain's digital coupons. */
export function clipWhere(chain: string): string {
  const c = chain.toLowerCase().replace(/[^a-z]/g, "");
  if (c === "heb") return "Clip it in the H-E-B app or on heb.com";
  if (c.startsWith("lowesmarket")) return "Clip it in the Lowe's Market app";
  if (c.startsWith("brookshire")) return "Clip it in the Brookshire Brothers app";
  if (c === "kroger") return "Clip it in the Kroger app";
  return `Clip it in the ${chain} app`;
}

/** This week's coupons at a store (by the store that holds its deals). */
export async function loadCoupons(db: Firestore, dealStoreId: string): Promise<StoreCoupon[]> {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  const snap = await db.collection("deals").where("storeId", "==", dealStoreId).get();
  const out: StoreCoupon[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    const text = String(d.promo ?? "");
    if (!COUPON.test(text)) continue;
    const validTo = String(d.validTo ?? "").slice(0, 10);
    if (validTo && validTo < today) continue;
    // A priceless coupon from the price file carries its amount in savings ("$2 off").
    const savings = d.salePrice == null && typeof d.savings === "number" ? (d.savings as number) : couponSavings(text);
    out.push({ name: String(d.name), text: text.slice(0, 200), savings });
  }
  return out;
}

const PickSchema = z.object({
  picks: z.array(
    z.object({
      item: z.number().int().describe("The ITEM number"),
      choice: z.string().nullable().describe("Letter of the coupon that applies to this item, or null"),
    })
  ),
});

const SYSTEM = `You match grocery list items to a store's coupons. For each ITEM, pick the coupon letter only if
a shopper buying that item could use the coupon on it: the coupon covers that kind of product (a brand-wide
coupon like "Colgate toothpaste" fits "toothpaste"). Never match a different product that merely shares a word
("milk" is not "milk chocolate"; "chicken" is not "chicken broth"). Use null when none clearly fits.`;

/**
 * For each item, the coupon (if any) at one store. Word matching makes a short list per item;
 * one small Haiku call picks, since words alone can't tell "milk" from "milk chocolate".
 */
export async function matchCoupons(
  anthropic: Anthropic,
  items: string[],
  coupons: StoreCoupon[]
): Promise<{ matches: (StoreCoupon | null)[]; inputTokens: number; outputTokens: number }> {
  const none = { matches: items.map(() => null), inputTokens: 0, outputTokens: 0 };
  if (!coupons.length || !items.length) return none;
  // shortlist() works on price book items; coupons have no price, so they rank by words only.
  const asBook: (PriceBookItem & { i: number })[] = coupons.map((c, i) => ({
    name: `${c.name} ${c.text}`, size: null, price: 0, soldBy: "UNIT", category: null, source: "weekly-ad", seenAt: "", i,
  }));
  const letters = "abcdef";
  const cands = items.map((it) => (shortlist(it, asBook, letters.length) as typeof asBook).map((b) => coupons[b.i]));
  if (cands.every((c) => c.length === 0)) return none;

  const lines: string[] = [];
  items.forEach((it, i) => {
    if (!cands[i].length) return;
    lines.push(`ITEM ${i + 1}: ${it}`);
    cands[i].forEach((c, j) => lines.push(`  ${letters[j]}) ${c.name} | ${c.text}`));
  });
  const response = await anthropic.beta.messages.parse({
    model: MATCH_MODEL,
    max_tokens: 2000,
    output_config: { format: betaZodOutputFormat(PickSchema) },
    system: SYSTEM,
    messages: [{ role: "user", content: lines.join("\n") }],
  });
  const matches: (StoreCoupon | null)[] = items.map(() => null);
  for (const pick of response.parsed_output?.picks ?? []) {
    const i = pick.item - 1;
    if (!cands[i] || !pick.choice) continue;
    const c = cands[i][letters.indexOf(pick.choice.trim().toLowerCase())];
    if (c) matches[i] = c;
  }
  return { matches, inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
}
