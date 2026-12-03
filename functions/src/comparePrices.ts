/**
 * "Compare prices" on the shopping list: prices each list item at a few of the shopper's
 * stores, so they can pick where to buy each thing.
 *
 * Only real prices count here: each store's own price book, its price region's book
 * (stores/{id}.everydayFrom), shoppers' receipts, and this week's ad prices (deals/). A store with no price for an item just
 * shows no price; a Kroger price never stands in for another chain the way it does in plans.
 *
 * Amazon isn't priced: Amazon only allows showing its prices from its product API, which an
 * Associates account gets after it has made sales. The app links each item to an Amazon search.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { Firestore } from "firebase-admin/firestore";
import { ItemPrice, priceRegularItems } from "./priceItems";

export const COMPARE_LIMITS = { maxStores: 5, maxItems: 40 };

export interface CompareItem {
  text: string;
  note: string;
}

export interface StoreSummary {
  storeId: string;
  storeName: string;
  chain: string;
  /** Items this store has a price for. */
  priced: number;
  /** Sum of the priced items' line totals. */
  total: number;
}

export interface ComparedPrice extends ItemPrice {
  storeId: string;
  /** The price book has a current promo price for it. */
  onSale: boolean;
}

export interface CompareResult {
  stores: StoreSummary[];
  /** Same order as the items sent. Each item's prices, cheapest first. */
  items: { text: string; prices: ComparedPrice[] }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function compareListPrices(
  db: Firestore,
  anthropic: Anthropic,
  storeIds: string[],
  items: CompareItem[]
): Promise<CompareResult & { inputTokens: number; outputTokens: number }> {
  const storeDocs = await Promise.all(storeIds.map((id) => db.doc(`stores/${id}`).get()));
  const stores = storeDocs.filter((d) => d.exists);

  // One small model call per store, all at once, so a long list stays quick.
  const perStore = await Promise.all(
    stores.map((s) =>
      priceRegularItems(
        db,
        anthropic,
        items.map((it) => ({ item: it.text, quantityNote: it.note || "1", buyCount: 1, storeId: s.id })),
        false,
        true
      ).catch(() => ({ prices: items.map(() => null), inputTokens: 0, outputTokens: 0 }))
    )
  );

  const out: CompareResult["items"] = items.map((it) => ({ text: it.text, prices: [] }));
  const summaries: StoreSummary[] = stores.map((s, si) => {
    let priced = 0;
    let total = 0;
    perStore[si].prices.forEach((p, i) => {
      if (!p || p.source === "estimate") return;
      priced++;
      total += p.lineTotal;
      out[i].prices.push({ ...p, storeId: s.id, onSale: p.unitPrice < p.regularUnitPrice || p.onAd === true });
    });
    return {
      storeId: s.id,
      storeName: (s.get("name") as string | undefined) ?? s.id,
      chain: (s.get("chain") as string | undefined) ?? "",
      priced,
      total: round2(total),
    };
  });
  for (const it of out) it.prices.sort((a, b) => a.lineTotal - b.lineTotal);

  return {
    stores: summaries,
    items: out,
    inputTokens: perStore.reduce((n, r) => n + r.inputTokens, 0),
    outputTokens: perStore.reduce((n, r) => n + r.outputTokens, 0),
  };
}
