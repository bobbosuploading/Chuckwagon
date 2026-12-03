/**
 * Adds up recipe amounts ("2 avocados", "1/2 lb", "8 oz") so a shopping list line can show one
 * total for the meals picked, in code, with no model call.
 */

/** A parsed amount: a number in a base unit of one kind. */
export interface Amount {
  value: number;
  /** "weight" is pounds, "volume" is cups, "count" is the counted thing (`unit`). */
  kind: "weight" | "volume" | "count";
  /** For counts, the singular noun being counted ("avocado", "can"), or "" for a bare number. */
  unit: string;
}

const WEIGHT: Record<string, number> = { lb: 1, lbs: 1, pound: 1, pounds: 1, oz: 1 / 16, ounce: 1 / 16, ounces: 1 / 16 };
const VOLUME: Record<string, number> = {
  cup: 1, cups: 1, c: 1,
  tbsp: 1 / 16, tablespoon: 1 / 16, tablespoons: 1 / 16, tbs: 1 / 16,
  tsp: 1 / 48, teaspoon: 1 / 48, teaspoons: 1 / 48,
  "fl oz": 1 / 8, quart: 4, quarts: 4, qt: 4, pint: 2, pints: 2, gallon: 16, gallons: 16,
};
const WORD_NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, dozen: 12, half: 0.5,
};
const UNICODE_FRACTIONS: Record<string, string> = { "½": " 1/2", "¼": " 1/4", "¾": " 3/4", "⅓": " 1/3", "⅔": " 2/3", "⅛": " 1/8" };
/** Size and prep words to skip between the number and the noun: "2 large ripe avocados". */
const SKIP = new Set(["large", "medium", "small", "ripe", "whole", "fresh", "big", "extra", "jumbo", "about", "roughly", "approx", "approximately", "heaping", "packed", "boneless", "skinless"]);

/** "avocados" -> "avocado", "tomatoes" -> "tomato", "peppers" -> "pepper". */
export function singular(w: string): string {
  if (w.length <= 3) return w;
  if (/(ies)$/.test(w)) return w.slice(0, -3) + "y";
  if (/(oes|ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (/s$/.test(w) && !/ss$/.test(w)) return w.slice(0, -1);
  return w;
}

function plural(w: string, n: number): string {
  if (n <= 1 || !w) return w;
  if (/[^aeiou]y$/.test(w)) return w.slice(0, -1) + "ies";
  if (/(ch|sh|ss|x)$/.test(w) || /(tomato|potato)$/.test(w)) return w + "es";
  return w + "s";
}

/**
 * Reads the amount at the start of a recipe amount: "2 large avocados", "1 1/2 lb", "8 oz",
 * "½ cup", "a dozen eggs", "3-4 chops" (takes the high end). Null when it doesn't start with an amount.
 */
export function parseAmount(text: string): Amount | null {
  let t = text.toLowerCase();
  for (const [f, r] of Object.entries(UNICODE_FRACTIONS)) t = t.split(f).join(r);
  t = t.replace(/\(.*?\)/g, " ").replace(/,.*$/, "").replace(/\s+/g, " ").trim();
  t = t.replace(/^(about|around|roughly|approx\.?|approximately)\s+/, "");

  let value: number | null = null;
  let rest = t;
  const num = t.match(/^(\d+(?:\.\d+)?)(?:\s+(\d+)\/(\d+))?(?:\s*(?:-|to)\s*(\d+(?:\.\d+)?))?/);
  const frac = t.match(/^(\d+)\/(\d+)/);
  if (frac) {
    value = Number(frac[1]) / Number(frac[2]);
    rest = t.slice(frac[0].length);
  } else if (num) {
    value = Number(num[4] ?? num[1]);
    if (!num[4] && num[2]) value += Number(num[2]) / Number(num[3]);
    rest = t.slice(num[0].length);
  } else {
    const word = t.match(/^([a-z]+)\b/);
    if (word && WORD_NUMBERS[word[1]] !== undefined) {
      value = WORD_NUMBERS[word[1]];
      rest = t.slice(word[0].length);
      // "a dozen", "half a", "half of a"
      const more = rest.match(/^\s*(dozen|of a|a|an)\b/);
      if (more) {
        if (more[1] === "dozen") value *= 12;
        rest = rest.slice(more[0].length);
      }
    }
  }
  if (value === null || !isFinite(value) || value <= 0) return null;

  const words = rest.trim().split(" ").filter(Boolean);
  if (words[0] === "fl" && words[1]?.startsWith("oz")) return { value: value * VOLUME["fl oz"], kind: "volume", unit: "" };
  const first = (words[0] ?? "").replace(/\.$/, "");
  if (WEIGHT[first] !== undefined) return { value: value * WEIGHT[first], kind: "weight", unit: "" };
  if (VOLUME[first] !== undefined) return { value: value * VOLUME[first], kind: "volume", unit: "" };
  const noun = words.find((w) => !SKIP.has(w));
  return { value, kind: "count", unit: noun ? singular(noun.replace(/[^a-z]/g, "")) : "" };
}

/** True when two amounts can be added (both weights, both volumes, or counts of the same thing). */
function sameKind(a: Amount, b: Amount): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "count") return true;
  return a.unit === b.unit || a.unit === "" || b.unit === "";
}

/** Adds amounts when they're all the same kind; null otherwise. A bare number takes the other's noun. */
export function sumAmounts(list: Amount[]): Amount | null {
  if (list.length === 0) return null;
  let total: Amount = { ...list[0] };
  for (const a of list.slice(1)) {
    if (!sameKind(total, a)) return null;
    total = { value: total.value + a.value, kind: total.kind, unit: total.unit || a.unit };
  }
  return total;
}

/** Up to quarters: 1.25 -> "1 1/4", 0.5 -> "1/2". */
function quarters(v: number): string {
  const q = Math.round(v * 4) / 4;
  const whole = Math.floor(q);
  const part = ["", "1/4", "1/2", "3/4"][Math.round((q - whole) * 4)];
  if (!whole) return part || "1/4";
  return part ? `${whole} ${part}` : `${whole}`;
}

/**
 * How much to buy, written for the list: counts round up to whole ones ("3 avocados"), weights
 * show in lb (or oz under half a pound), volumes in cups (or tbsp/tsp when small).
 */
export function formatAmount(a: Amount): string {
  if (a.kind === "weight") {
    if (a.value < 0.5) return `${Math.max(1, Math.round(a.value * 16))} oz`;
    return `${quarters(a.value)} lb`;
  }
  if (a.kind === "volume") {
    if (a.value >= 0.25) return `${quarters(a.value)} ${a.value > 1 ? "cups" : "cup"}`;
    const tbsp = a.value * 16;
    if (tbsp >= 1) return `${quarters(tbsp)} tbsp`;
    return `${quarters(a.value * 48)} tsp`;
  }
  const n = Math.max(1, Math.ceil(a.value - 1e-9));
  return a.unit ? `${n} ${plural(a.unit, n)}` : `${n}`;
}

/**
 * One amount for a list line from each meal's recipe amount. Adds them when they match
 * ("2 avocados" + "1 avocado" -> "3 avocados", "8 oz" + "1 lb" -> "1 1/2 lb"). When they don't,
 * puts like with like and joins the rest ("1 lb + 2 cups"). Null when nothing parses.
 */
export function totalAmount(amounts: string[]): string | null {
  const parsed = amounts.map((a) => ({ text: a.trim(), amount: parseAmount(a) })).filter((p) => p.text);
  if (parsed.length === 0) return null;
  const all = sumAmounts(parsed.map((p) => p.amount).filter((a): a is Amount => a !== null));
  if (all && parsed.every((p) => p.amount)) return formatAmount(all);
  if (parsed.every((p) => !p.amount)) return null;
  // Mixed: add up each kind, keep anything unreadable as written.
  const groups: Amount[] = [];
  const odd: string[] = [];
  for (const p of parsed) {
    if (!p.amount) {
      if (!odd.includes(p.text)) odd.push(p.text);
      continue;
    }
    const g = groups.find((x) => sameKind(x, p.amount!));
    if (g) {
      g.value += p.amount.value;
      g.unit = g.unit || p.amount.unit;
    } else groups.push({ ...p.amount });
  }
  return [...groups.map(formatAmount), ...odd].join(" + ");
}
