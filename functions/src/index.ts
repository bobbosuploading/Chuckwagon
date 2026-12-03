import { initializeApp } from "firebase-admin/app";
import { FieldValue, Firestore, getFirestore } from "firebase-admin/firestore";
import { defineSecret, defineString } from "firebase-functions/params";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireApp } from "./appCheck";
import Anthropic from "@anthropic-ai/sdk";
import { chooseMeals, MealPlan, NoDealsError, planMeals, PlanRequest } from "./plan";
import type { PlanProgress } from "./planProgress";
import { cleanMealName, dislikedMealsFrom, saveMealDisliked } from "./dislikedMeals";
import { saveMealLiked } from "./likedMeals";
import { cleanNote, mealNotesFrom, saveMealNote as storeMealNote } from "./mealNotes";
import { ReceiptError, scanReceipt } from "./receipts";
import { AdScanError, fixAdScanDates, scanAd, SHOPPER_AD } from "./adScans";
import { deleteDealImages, sweepOldDealImages } from "./dealImages";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { ShareError, shareDeal, voteSharedDeal } from "./sharedDeals";
export { checkSaleWatch, saveNotificationSettings, sendNotifications, sendTestNotification } from "./notifications";
import { appSiteAssociation, invitePageHtml, MealShareError, SHARE_HOST, SHARE_ID, shareMeals, SharedMeals, sharePageHtml } from "./sharedMeals";
import {
  cleanMemberName,
  createInvite,
  describeInvite,
  ensureHousehold,
  HOUSEHOLD_LIMITS,
  HouseholdError,
  INVITE_CODE,
  joinHousehold,
  leaveHousehold,
} from "./households";
import { lookupBarcode, normalizeBarcode } from "./barcodes";
import { COMPARE_LIMITS, compareListPrices } from "./comparePrices";
import { checkPriceFile, importPriceFile, lastImported, summarize } from "./priceFile";
import { timingSafeEqual } from "node:crypto";

initializeApp();

// Deal collection does NOT run here: Kroger's bot protection blocks requests
// from Google Cloud. It runs from GitHub Actions instead
// (.github/workflows/collect-kroger.yml -> functions/src/cli.ts).

const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");

/** Spending guards. Everyday plans cost about half a cent; premium about 17 cents. */
const LIMITS = {
  freePerDay: 3, // everyday plans per user per day
  bonusPerDay: 3, // extra everyday plans a day earned by scanning receipts (one per receipt)
  receiptsPerChefPick: 3, // every 3rd new receipt earns one free Chef's pick
  premiumPerMonth: 10, // premium (Opus) plans per subscriber per month, about $1.70
  allUsersPerDay: 300, // kill switch: total plans per day across everyone
};

/** Central-time date, so limits reset at midnight in Texas. */
function today(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

/**
 * Counts this request against the daily limits, or refuses it.
 * Premium is allowed only when users/{uid}.premium is true (set by the backend, never the app).
 */
/** What reservePlan counted, so a plan that fails can give it back (releasePlan). */
interface PlanReservation {
  uid: string;
  day: string;
  premium: boolean;
  usedCredit: boolean;
}

async function reservePlan(db: Firestore, uid: string, premium: boolean): Promise<PlanReservation> {
  const day = today();
  const userRef = db.collection("users").doc(uid);
  const mine = db.collection("usage").doc(`${uid}_${day}`);
  const everyone = db.collection("usage").doc(`all_${day}`);
  const month = db.collection("usage").doc(`${uid}_${day.slice(0, 7)}`);
  return db.runTransaction(async (tx) => {
    const [user, m, e, mo] = await Promise.all([tx.get(userRef), tx.get(mine), tx.get(everyone), tx.get(month)]);
    // Non-premium shoppers can use a free Chef's pick earned by scanning receipts.
    const credits = (user.get("chefPickCredits") as number | undefined) ?? 0;
    const useCredit = premium && user.get("premium") !== true && credits > 0;
    if (premium && user.get("premium") !== true && !useCredit) {
      throw new HttpsError(
        "permission-denied",
        `Chef's pick is a premium feature. Scan ${LIMITS.receiptsPerChefPick} receipts to earn a free one!`
      );
    }
    if (premium && !useCredit && ((mo.get("premium") as number | undefined) ?? 0) >= LIMITS.premiumPerMonth) {
      throw new HttpsError("resource-exhausted", `You've used all ${LIMITS.premiumPerMonth} Chef's picks this month. Everyday plans still work.`);
    }
    const bonus = Math.min((m.get("bonus") as number | undefined) ?? 0, LIMITS.bonusPerDay);
    const allowed = LIMITS.freePerDay + bonus;
    if (!premium && ((m.get("free") as number | undefined) ?? 0) >= allowed) {
      throw new HttpsError("resource-exhausted", `You've made ${allowed} plans today. Scan a receipt for another one, or come back tomorrow. Your saved plans are under My plans.`);
    }
    if (useCredit) tx.set(userRef, { chefPickCredits: FieldValue.increment(-1) }, { merge: true });
    if (((e.get("total") as number | undefined) ?? 0) >= LIMITS.allUsersPerDay) {
      throw new HttpsError("resource-exhausted", "Chuckwagon is extra busy today. Please try again tomorrow.");
    }
    if (premium) tx.set(month, { uid, month: day.slice(0, 7), premium: FieldValue.increment(1) }, { merge: true });
    else tx.set(mine, { uid, day, free: FieldValue.increment(1) }, { merge: true });
    tx.set(everyone, { day, total: FieldValue.increment(1) }, { merge: true });
    return { uid, day, premium, usedCredit: useCredit };
  });
}

/**
 * Gives back what reservePlan counted when the plan fails, so a shopper isn't charged one of
 * their daily plans (or a Chef's pick) for our error. Never throws.
 */
async function releasePlan(db: Firestore, r: PlanReservation): Promise<void> {
  try {
    const batch = db.batch();
    if (r.usedCredit) batch.set(db.collection("users").doc(r.uid), { chefPickCredits: FieldValue.increment(1) }, { merge: true });
    if (r.premium) batch.set(db.collection("usage").doc(`${r.uid}_${r.day.slice(0, 7)}`), { premium: FieldValue.increment(-1) }, { merge: true });
    else batch.set(db.collection("usage").doc(`${r.uid}_${r.day}`), { free: FieldValue.increment(-1) }, { merge: true });
    batch.set(db.collection("usage").doc(`all_${r.day}`), { total: FieldValue.increment(-1) }, { merge: true });
    await batch.commit();
  } catch (err) {
    logger.warn("Couldn't give back a failed plan", err);
  }
}

/** During testing, deals are collected for at most this many areas (ZIP codes). */
const MAX_AREAS = 15;

/**
 * Adds a shopper's ZIP to areas/{zip}, the list of places the collectors cover.
 * Returns "ready" if deals are already collected there, "pending" if the first
 * collection still has to run, or "waitlist" if the beta is full.
 */
export const registerArea = onCall(async (request) => {
  requireApp(request, "registerArea");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const zip = String(request.data?.zip ?? "").trim();
  if (!/^\d{5}$/.test(zip)) throw new HttpsError("invalid-argument", "Please send a 5-digit ZIP code");
  const db = getFirestore();
  const uid = request.auth.uid;
  const status = await db.runTransaction(async (tx) => {
    const ref = db.collection("areas").doc(zip);
    const area = await tx.get(ref);
    const now = new Date().toISOString();
    if (area.exists) {
      tx.update(ref, { users: FieldValue.arrayUnion(uid), lastRequestedAt: now });
      return area.get("status") as string;
    }
    // Areas we already collect for (like the original El Campo ZIP) count as ready.
    const [byZip, byAddress] = await Promise.all([
      tx.get(db.collection("stores").where("zip", "==", zip).limit(1)),
      tx.get(db.collection("stores").where("address.zipCode", "==", zip).limit(1)),
    ]);
    const active = await tx.get(db.collection("areas").where("status", "in", ["ready", "pending"]).count());
    const status = !byZip.empty || !byAddress.empty ? "ready" : active.data().count >= MAX_AREAS ? "waitlist" : "pending";
    tx.set(ref, { zip, status, users: [uid], createdAt: now, lastRequestedAt: now });
    return status;
  });
  logger.info("Area registered", { zip, status });
  return { status };
});

/**
 * Unlocks premium for testers. Codes live in codes/{CODE} (create them in the Firebase console):
 *   premium: true, maxUses: 25, uses: 0, expiresAt: "2027-02-01" (optional)
 */
export const redeemTesterCode = onCall(async (request) => {
  requireApp(request, "redeemTesterCode");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const code = String(request.data?.code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{4,32}$/.test(code)) throw new HttpsError("invalid-argument", "That code doesn't look right.");
  const db = getFirestore();
  const uid = request.auth.uid;
  await db.runTransaction(async (tx) => {
    const ref = db.collection("codes").doc(code);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("premium") !== true) throw new HttpsError("not-found", "That code isn't valid.");
    const expires = snap.get("expiresAt") as string | undefined;
    if (expires && Date.parse(expires) < Date.now()) throw new HttpsError("failed-precondition", "That code has expired.");
    const uses = (snap.get("uses") as number | undefined) ?? 0;
    const max = (snap.get("maxUses") as number | undefined) ?? 25;
    if (uses >= max) throw new HttpsError("resource-exhausted", "That code has been used up.");
    tx.update(ref, { uses: FieldValue.increment(1), usedBy: FieldValue.arrayUnion(uid) });
    tx.set(db.collection("users").doc(uid), { premium: true, premiumSource: `code:${code}`, premiumSince: new Date().toISOString() }, { merge: true });
  });
  logger.info("Tester code redeemed", { uid, code });
  return { premium: true };
});

/**
 * "Build a meal plan" (one to three stores). Called from the iOS app (and later Bloom Circle) by signed-in users.
 * Saves the plan to plans/{id} and returns it.
 */
export const planMealsForStore = onCall(
  // A Chef's pick (Opus) plan across two stores can take a few minutes, more when it redrafts
  // to fit a budget. The app waits a little longer than this (Backend.planMeals).
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 540, memory: "512MiB" },
  async (request) => {
    requireApp(request, "planMealsForStore");
    if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to plan meals");
    const data = request.data as PlanRequest;
    // A "no store trip" plan cooks from what's at home, so it needs no store.
    if (!data?.storeId && data?.storeTrip !== "none") throw new HttpsError("invalid-argument", "storeId is required");
    const db = getFirestore();
    const uid = request.auth.uid;
    const reservation = await reservePlan(db, uid, data.premium === true);
    // Live progress the app watches while it waits (planProgress/{progressId}, readable only by
    // this user). Writes go one at a time, in order, and never hold up or fail the plan.
    const progressId = typeof data.progressId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(data.progressId) ? data.progressId : null;
    const progressRef = progressId ? db.collection("planProgress").doc(progressId) : null;
    let progressWrites: Promise<unknown> = Promise.resolve();
    const onProgress = progressRef
      ? (p: PlanProgress) => {
          progressWrites = progressWrites
            .then(() => progressRef.set({ uid, ...p, updatedAt: new Date() }))
            .catch((err) => logger.warn("Progress write failed", err));
        }
      : undefined;
    const { progressId: _progressId, ...sent } = data;
    // Meals the shopper said not to suggest again, and their own notes on meals, come from their
    // account, not from the app.
    const account = await db.collection("users").doc(uid).get();
    const req: PlanRequest = {
      ...sent,
      dislikedMeals: dislikedMealsFrom(account.get("dislikedMeals")),
      mealNotes: mealNotesFrom(account.get("mealNotes")),
    };
    try {
      const plan = await planMeals(db, new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() }), req, { onProgress });
      const ref = await db.collection("plans").add({ ...plan, uid });
      logger.info("Plan created", { id: ref.id, model: plan.model, usage: plan.usage });
      return { id: ref.id, ...plan };
    } catch (err) {
      // A failed plan doesn't count toward the shopper's limits.
      await releasePlan(db, reservation);
      if (err instanceof NoDealsError) {
        logger.warn("Plan skipped: no current deals", { storeIds: err.storeIds });
        const names = err.storeNames.join(" or ");
        throw new HttpsError(
          "failed-precondition",
          `${names} has no sales loaded right now. A new weekly ad usually shows up within a day. Try another store, or check back later. This didn't count toward today's plans.`
        );
      }
      logger.error("Plan failed", err);
      throw new HttpsError("internal", "We couldn't make that plan just now. Please try again in a minute.");
    } finally {
      // The app has the plan (or the error) now, so the progress doc isn't needed.
      if (progressRef) await progressWrites.then(() => progressRef.delete()).catch(() => undefined);
    }
  }
);

/**
 * "Don't suggest again" on a meal, or undo it. Data: { name, disliked: true | false }.
 * Saves users/{uid}.dislikedMeals (see dislikedMeals.ts), takes the meal off the Keepers, and
 * returns { dislikedMeals, likedMeals }. No model call; later plans read the list.
 */
export const dislikeMeal = onCall(async (request) => {
  requireApp(request, "dislikeMeal");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const name = cleanMealName(request.data?.name);
  if (!name) throw new HttpsError("invalid-argument", "Send the meal's name");
  const disliked = request.data?.disliked !== false;
  const ratings = await saveMealDisliked(getFirestore(), request.auth.uid, name, disliked);
  logger.info("Disliked meals changed", { uid: request.auth.uid, disliked, count: ratings.dislikedMeals.length });
  return ratings;
});

/**
 * "Keeper" on a meal, or undo it. Data: { name, liked: true | false, meal?: recipe }.
 * Saves users/{uid}.likedMeals with the recipe (see likedMeals.ts) so the app's saved-meal
 * picker can show Keepers first, takes the meal off the disliked list, and returns
 * { likedMeals, dislikedMeals }. No model call, and plans don't read it.
 */
export const likeMeal = onCall(async (request) => {
  requireApp(request, "likeMeal");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const name = cleanMealName(request.data?.name);
  if (!name) throw new HttpsError("invalid-argument", "Send the meal's name");
  const liked = request.data?.liked !== false;
  const ratings = await saveMealLiked(getFirestore(), request.auth.uid, name, liked, request.data?.meal);
  logger.info("Liked meals changed", { uid: request.auth.uid, liked, count: ratings.likedMeals.length });
  return ratings;
});

/**
 * The shopper's own note on a meal ("used twice the garlic"), or an empty note to delete it.
 * Data: { name, note }. Saves users/{uid}.mealNotes (see mealNotes.ts) and returns { mealNotes }.
 * No model call; later plans read the newest few.
 */
export const saveMealNote = onCall(async (request) => {
  requireApp(request, "saveMealNote");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const name = cleanMealName(request.data?.name);
  if (!name) throw new HttpsError("invalid-argument", "Send the meal's name");
  const note = cleanNote(request.data?.note);
  const mealNotes = await storeMealNote(getFirestore(), request.auth.uid, name, note);
  logger.info("Meal notes changed", { uid: request.auth.uid, deleted: !note, count: mealNotes.length });
  return { mealNotes };
});

/**
 * Picks which meal ideas to cook in a plan made with extraMeals, and rebuilds its grocery
 * list and totals from the prices saved with it. No model call and no plan used up.
 * Data: { planId, meals: [meal names] }. Returns the updated plan.
 */
export const choosePlanMeals = onCall(async (request) => {
  requireApp(request, "choosePlanMeals");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const { planId, meals } = (request.data ?? {}) as { planId?: string; meals?: unknown };
  if (!planId || !Array.isArray(meals)) throw new HttpsError("invalid-argument", "planId and meals are required");
  const names = meals.filter((m): m is string => typeof m === "string").slice(0, 20);
  const db = getFirestore();
  const ref = db.collection("plans").doc(planId);
  const snap = await ref.get();
  if (!snap.exists || snap.get("uid") !== request.auth.uid) throw new HttpsError("not-found", "That plan wasn't found.");
  const plan = snap.data() as MealPlan;
  let picked;
  try {
    picked = chooseMeals(plan, names);
  } catch (err) {
    throw new HttpsError("failed-precondition", (err as Error).message);
  }
  // Firestore rejects undefined values; a plan without a budget has none to save.
  const update = JSON.parse(JSON.stringify(picked));
  await ref.update(update);
  return { id: ref.id, ...plan, ...picked, checked: snap.get("checked") ?? [] };
});

/** Receipt scans cost about a third of a cent each (Haiku reading one photo). */
const RECEIPT_LIMITS = { perUserPerDay: 10, allUsersPerDay: 500 };

/**
 * Photo uploads on a weak cell signal can take a minute or more before the model even starts,
 * so photo functions get 4 minutes. The app waits a little longer than this (Backend.swift).
 */
const PHOTO_TIMEOUT_SECONDS = 240;
/** Shown when a photo scan fails for a reason the shopper can't fix (details go to the log). */
const PHOTO_FAILED = "We couldn't read that photo just now. Please try again in a minute.";

/**
 * "Scan a receipt": reads a receipt photo and saves its everyday prices for that store,
 * so meal plans can price items that aren't on sale. Data: { storeId, imageBase64, mediaType }.
 */
export const scanReceiptPhoto = onCall(
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: PHOTO_TIMEOUT_SECONDS, memory: "512MiB" },
  async (request) => {
    requireApp(request, "scanReceiptPhoto");
    if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to scan receipts");
    const { storeId, storeName, zip, lat, lng, imageBase64, mediaType } = (request.data ?? {}) as {
      storeId?: string;
      storeName?: string;
      zip?: string;
      lat?: number;
      lng?: number;
      imageBase64?: string;
      mediaType?: string;
    };
    if ((!storeId && !zip) || !imageBase64) throw new HttpsError("invalid-argument", "storeId or zip, and imageBase64, are required");
    if (imageBase64.length > 7_000_000) throw new HttpsError("invalid-argument", "That photo is too large.");
    const type = (["image/jpeg", "image/png", "image/webp"].includes(mediaType ?? "") ? mediaType : "image/jpeg") as
      "image/jpeg" | "image/png" | "image/webp";

    const db = getFirestore();
    const uid = request.auth.uid;
    const day = today();
    const mine = db.collection("usage").doc(`${uid}_${day}`);
    const everyone = db.collection("usage").doc(`all_${day}`);
    await db.runTransaction(async (tx) => {
      const [m, e] = await Promise.all([tx.get(mine), tx.get(everyone)]);
      if (((m.get("receipts") as number | undefined) ?? 0) >= RECEIPT_LIMITS.perUserPerDay) {
        throw new HttpsError("resource-exhausted", `You've scanned ${RECEIPT_LIMITS.perUserPerDay} receipts today. Thanks! Try again tomorrow.`);
      }
      if (((e.get("receipts") as number | undefined) ?? 0) >= RECEIPT_LIMITS.allUsersPerDay) {
        throw new HttpsError("resource-exhausted", "Receipt scanning is extra busy today. Please try again tomorrow.");
      }
      tx.set(mine, { uid, day, receipts: FieldValue.increment(1) }, { merge: true });
      tx.set(everyone, { day, receipts: FieldValue.increment(1) }, { merge: true });
    });

    try {
      const where = {
        storeId: storeId || undefined,
        storeName: typeof storeName === "string" ? storeName.slice(0, 60) : undefined,
        zip: zip ? String(zip).trim() : undefined,
        lat: typeof lat === "number" && Number.isFinite(lat) ? lat : undefined,
        lng: typeof lng === "number" && Number.isFinite(lng) ? lng : undefined,
      };
      const result = await scanReceipt(db, new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() }), uid, where, imageBase64, type);
      logger.info("Receipt scanned", { uid, storeId: result.storeId, newStore: result.newStore, items: result.items.length, receiptId: result.receiptId });
      return { ...result, reward: await rewardReceipt(db, uid, day, result.duplicate, result.items.length) };
    } catch (err) {
      logger.warn("Receipt scan failed", err);
      if (err instanceof ReceiptError) throw new HttpsError("failed-precondition", err.message);
      throw new HttpsError("internal", PHOTO_FAILED);
    }
  }
);

/** Ad scans cost about the same as receipts. A shopper rarely has more than a few ad pages. */
const AD_LIMITS = { perUserPerDay: 10, allUsersPerDay: 300 };

/**
 * "Scan a weekly ad": reads one page of a printed weekly ad and saves its deals, for stores
 * whose ad we can't load automatically (see adScans.ts).
 * Data: { storeId } for one of the shopper's stores, or { zip, lat?, lng? } for a store we
 * don't have yet (named from the ad); plus { imageBase64, mediaType }. Optional
 * { validFrom, validTo }: dates the app already has for this ad (from other pages scanned with
 * it), used when this page doesn't print any.
 */
export const scanAdPhoto = onCall(
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: PHOTO_TIMEOUT_SECONDS, memory: "512MiB" },
  async (request) => {
    requireApp(request, "scanAdPhoto");
    if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to scan ads");
    const { storeId, storeName, zip, lat, lng, imageBase64, mediaType, validFrom, validTo } = (request.data ?? {}) as {
      storeId?: string;
      storeName?: string;
      zip?: string;
      lat?: number;
      lng?: number;
      imageBase64?: string;
      mediaType?: string;
      validFrom?: string;
      validTo?: string;
    };
    if ((!storeId && !zip) || !imageBase64) throw new HttpsError("invalid-argument", "storeId or zip, and imageBase64, are required");
    if (imageBase64.length > 7_000_000) throw new HttpsError("invalid-argument", "That photo is too large.");
    const type = (["image/jpeg", "image/png", "image/webp"].includes(mediaType ?? "") ? mediaType : "image/jpeg") as
      "image/jpeg" | "image/png" | "image/webp";

    const db = getFirestore();
    const uid = request.auth.uid;
    const day = today();
    const mine = db.collection("usage").doc(`${uid}_${day}`);
    const everyone = db.collection("usage").doc(`all_${day}`);
    await db.runTransaction(async (tx) => {
      const [m, e] = await Promise.all([tx.get(mine), tx.get(everyone)]);
      if (((m.get("adScans") as number | undefined) ?? 0) >= AD_LIMITS.perUserPerDay) {
        throw new HttpsError("resource-exhausted", `You've scanned ${AD_LIMITS.perUserPerDay} ad pages today. Thanks! Try again tomorrow.`);
      }
      if (((e.get("adScans") as number | undefined) ?? 0) >= AD_LIMITS.allUsersPerDay) {
        throw new HttpsError("resource-exhausted", "Ad scanning is extra busy today. Please try again tomorrow.");
      }
      tx.set(mine, { uid, day, adScans: FieldValue.increment(1) }, { merge: true });
      tx.set(everyone, { day, adScans: FieldValue.increment(1) }, { merge: true });
    });

    try {
      const where = {
        storeId: storeId || undefined,
        storeName: typeof storeName === "string" ? storeName.slice(0, 60) : undefined,
        zip: zip ? String(zip).trim() : undefined,
        lat: typeof lat === "number" && Number.isFinite(lat) ? lat : undefined,
        lng: typeof lng === "number" && Number.isFinite(lng) ? lng : undefined,
      };
      const known = {
        validFrom: typeof validFrom === "string" ? validFrom.slice(0, 10) : null,
        validTo: typeof validTo === "string" ? validTo.slice(0, 10) : null,
      };
      const result = await scanAd(db, new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() }), uid, where, imageBase64, type, day, known);
      logger.info("Ad scanned", { uid, storeId: result.storeId, newStore: result.newStore, deals: result.deals.length, datesSource: result.datesSource });
      return { ...result, reward: await rewardReceipt(db, uid, day, result.duplicate, result.deals.length) };
    } catch (err) {
      logger.warn("Ad scan failed", err);
      if (err instanceof AdScanError) throw new HttpsError("failed-precondition", err.message);
      throw new HttpsError("internal", PHOTO_FAILED);
    }
  }
);

/**
 * Nightly: removes deals from shopper ad photos whose ad has ended, with their pictures, and
 * any leftover pictures older than an ad can run. (A store's ended deals also go when someone
 * scans it again; this catches stores nobody scans again.)
 */
export const cleanEndedAdScans = onSchedule(
  { schedule: "every day 03:15", timeZone: "America/Chicago", memory: "256MiB" },
  async () => {
    const db = getFirestore();
    const day = today();
    const scanned = await db.collection("deals").where("source", "==", SHOPPER_AD).get();
    const ended = scanned.docs.filter((d) => String(d.get("validTo") ?? "").slice(0, 10) < day);
    if (ended.length) {
      const writer = db.bulkWriter();
      ended.forEach((d) => writer.delete(d.ref));
      await writer.close();
      await deleteDealImages(ended.map((d) => d.id));
    }
    const swept = await sweepOldDealImages();
    logger.info("Ended ad scans cleaned", { deals: ended.length, oldPictures: swept });
  }
);

/**
 * "Change dates" on the ad scan screen: moves the deals this shopper scanned at a store from one
 * end date to another, for pages that didn't print their dates (or printed them wrong).
 * Data: { storeId, fromValidTo, validFrom?, validTo }. No AI call.
 */
export const fixAdDates = onCall(async (request) => {
  requireApp(request, "fixAdDates");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to change ad dates");
  const { storeId, fromValidTo, validFrom, validTo } = (request.data ?? {}) as {
    storeId?: string;
    fromValidTo?: string;
    validFrom?: string | null;
    validTo?: string;
  };
  if (typeof storeId !== "string" || !storeId || storeId.includes("/") || typeof fromValidTo !== "string" || typeof validTo !== "string") {
    throw new HttpsError("invalid-argument", "storeId, fromValidTo and validTo are required");
  }
  try {
    const moved = await fixAdScanDates(getFirestore(), request.auth.uid, storeId, fromValidTo, typeof validFrom === "string" ? validFrom : null, validTo, today());
    logger.info("Ad dates changed", { uid: request.auth.uid, storeId, fromValidTo, validTo, moved });
    return { moved };
  } catch (err) {
    if (err instanceof AdScanError) throw new HttpsError("failed-precondition", err.message);
    logger.warn("Changing ad dates failed", err);
    throw new HttpsError("internal", "Couldn't change the dates. Try again.");
  }
});

/** Shared deals cost about the same as an ad scan (one Haiku call). */
const SHARE_LIMITS = { perUserPerDay: 10, allUsersPerDay: 300 };

/**
 * "Share a deal": a deal a shopper saw on social media, a deal site or in a message, shared as a
 * screenshot, a link and/or text. It shows at that store (or every store of the chain) until it
 * ends or shoppers say it's gone (see sharedDeals.ts).
 * Data: { storeId, imageBase64?, mediaType?, url?, text? }.
 */
export const shareDealPost = onCall(
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: PHOTO_TIMEOUT_SECONDS, memory: "512MiB" },
  async (request) => {
    requireApp(request, "shareDealPost");
    if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to share deals");
    const { storeId, imageBase64, mediaType, url, text } = (request.data ?? {}) as {
      storeId?: string;
      imageBase64?: string;
      mediaType?: string;
      url?: string;
      text?: string;
    };
    if (!storeId || typeof storeId !== "string") throw new HttpsError("invalid-argument", "Pick the store the deal is at.");
    if (!imageBase64 && !url && !text) throw new HttpsError("invalid-argument", "Share a screenshot, a link or the post's text.");
    if (imageBase64 && (typeof imageBase64 !== "string" || imageBase64.length > 7_000_000)) {
      throw new HttpsError("invalid-argument", "That picture is too large.");
    }
    const type = (["image/jpeg", "image/png", "image/webp"].includes(mediaType ?? "") ? mediaType : "image/jpeg") as
      "image/jpeg" | "image/png" | "image/webp";

    const db = getFirestore();
    const uid = request.auth.uid;
    const day = today();
    const mine = db.collection("usage").doc(`${uid}_${day}`);
    const everyone = db.collection("usage").doc(`all_${day}`);
    await db.runTransaction(async (tx) => {
      const [m, e] = await Promise.all([tx.get(mine), tx.get(everyone)]);
      if (((m.get("shares") as number | undefined) ?? 0) >= SHARE_LIMITS.perUserPerDay) {
        throw new HttpsError("resource-exhausted", `You've shared ${SHARE_LIMITS.perUserPerDay} deals today. Thanks! Try again tomorrow.`);
      }
      if (((e.get("shares") as number | undefined) ?? 0) >= SHARE_LIMITS.allUsersPerDay) {
        throw new HttpsError("resource-exhausted", "Deal sharing is extra busy today. Please try again tomorrow.");
      }
      tx.set(mine, { uid, day, shares: FieldValue.increment(1) }, { merge: true });
      tx.set(everyone, { day, shares: FieldValue.increment(1) }, { merge: true });
    });

    try {
      const result = await shareDeal(
        db,
        new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() }),
        uid,
        {
          storeId,
          imageBase64: imageBase64 || undefined,
          mediaType: type,
          url: typeof url === "string" ? url.slice(0, 2000) : undefined,
          text: typeof text === "string" ? text : undefined,
        },
        day
      );
      logger.info("Deal shared", { uid, storeId, scope: result.scope, deals: result.deals.length });
      return result;
    } catch (err) {
      logger.warn("Deal share failed", err);
      if (err instanceof ShareError) throw new HttpsError("failed-precondition", err.message);
      throw new HttpsError("internal", PHOTO_FAILED);
    }
  }
);

/** "Still there" / "Gone" on a deal a shopper shared. Data: { id, vote: "here" | "gone" }. */
export const voteSharedDealPost = onCall(async (request) => {
  requireApp(request, "voteSharedDealPost");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const { id, vote } = (request.data ?? {}) as { id?: string; vote?: string };
  if (!id || !/^[a-f0-9]{24}$/.test(id) || (vote !== "here" && vote !== "gone")) {
    throw new HttpsError("invalid-argument", "id and vote (here or gone) are required");
  }
  try {
    return await voteSharedDeal(getFirestore(), request.auth.uid, id, vote, today());
  } catch (err) {
    if (err instanceof ShareError) throw new HttpsError("not-found", err.message);
    throw err;
  }
});

/** Sharing costs nothing but a couple of Firestore writes; the cap only stops runaway loops. */
const MEAL_SHARE_LIMITS = { perUserPerDay: 50 };

/**
 * "Share" on a meal or a plan: copies it to sharedMeals/{id} and returns a link that opens it in
 * the other person's app (or a web page if they don't have it). See sharedMeals.ts.
 * Data: { planId, meal? } where meal is one meal's name; leave it out to share the whole plan.
 * Returns { id, url, title }.
 */
export const shareMealLink = onCall(async (request) => {
  requireApp(request, "shareMealLink");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const { planId, meal } = (request.data ?? {}) as { planId?: unknown; meal?: unknown };
  if (typeof planId !== "string" || !planId || planId.length > 64) throw new HttpsError("invalid-argument", "planId is required");
  if (meal !== undefined && meal !== null && typeof meal !== "string") throw new HttpsError("invalid-argument", "meal must be a name");
  const db = getFirestore();
  const uid = request.auth.uid;
  const mine = db.collection("usage").doc(`${uid}_${today()}`);
  await db.runTransaction(async (tx) => {
    const m = await tx.get(mine);
    if (((m.get("mealShares") as number | undefined) ?? 0) >= MEAL_SHARE_LIMITS.perUserPerDay) {
      throw new HttpsError("resource-exhausted", "You've shared a lot today. Try again tomorrow.");
    }
    tx.set(mine, { uid, day: today(), mealShares: FieldValue.increment(1) }, { merge: true });
  });
  try {
    const result = await shareMeals(db, uid, planId, typeof meal === "string" && meal ? meal : undefined);
    logger.info("Meal shared", { uid, planId, id: result.id, meal: !!meal });
    return result;
  } catch (err) {
    if (err instanceof MealShareError) throw new HttpsError("not-found", err.message);
    throw err;
  }
});

/** The Apple Team ID (developer.apple.com > Membership), for universal links. Set as a GitHub repo variable. */
const APPLE_TEAM_ID = defineString("APPLE_TEAM_ID", { default: "" });

/**
 * Web side of shared links, behind Firebase Hosting (firebase.json rewrites):
 * - /m/{id}: the shared meal as a page, with "Open in Chuckwagon" and a TestFlight link.
 *   iPhones with the app open the app instead and never load this.
 * - /.well-known/apple-app-site-association: tells iOS that /m/ links belong to the app.
 */
export const sharePage = onRequest({ memory: "256MiB", maxInstances: 5 }, async (req, res) => {
  if (req.path === "/.well-known/apple-app-site-association") {
    const teamId = APPLE_TEAM_ID.value().trim();
    if (!/^[A-Z0-9]{10}$/.test(teamId)) {
      res.status(404).send("Not set up yet");
      return;
    }
    res.set("Cache-Control", "public, max-age=3600");
    res.json(appSiteAssociation(teamId));
    return;
  }
  // Household invite links (/h/{code}): a page that opens the app, or offers the beta.
  const invite = /^\/h\/([^/]+)\/?$/.exec(req.path);
  if (invite) {
    const code = INVITE_CODE.test(invite[1]) ? invite[1] : "";
    res.set("Cache-Control", "private, max-age=60");
    res.status(code ? 200 : 404).type("html").send(invitePageHtml(code));
    return;
  }
  const match = /^\/m\/([^/]+)\/?$/.exec(req.path);
  const id = match?.[1] ?? "";
  let shared: SharedMeals | null = null;
  if (SHARE_ID.test(id)) {
    const snap = await getFirestore().collection("sharedMeals").doc(id).get();
    if (snap.exists) shared = snap.data() as SharedMeals;
  }
  // Shared items never change, so let Hosting's CDN keep them (fewer function runs).
  res.set("Cache-Control", shared ? "public, max-age=600, s-maxage=86400" : "public, max-age=60");
  res.status(shared ? 200 : 404).type("html").send(sharePageHtml(id, shared));
});

/** Shared shopping list callables need an Apple sign-in, so the household survives a reinstall. */
function requireAppleUser(request: { auth?: { uid: string; token: Record<string, unknown> } }): string {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const firebase = (request.auth.token.firebase ?? {}) as { identities?: Record<string, unknown> };
  if (!firebase.identities?.["apple.com"]) {
    throw new HttpsError("failed-precondition", "Sign in with Apple first (Settings, Account), so your shared list stays with you on any phone.");
  }
  return request.auth.uid;
}

function householdHttpsError(err: unknown): never {
  if (err instanceof HouseholdError) throw new HttpsError(err.code, err.message);
  throw err;
}

/**
 * Shared shopping list (households.ts): starts the shopper's household (a list of their own) if needed.
 * Data: { name? } (first name the others see). Returns { householdId, members: [{ uid, name }] }.
 */
export const startHousehold = onCall(async (request) => {
  requireApp(request, "startHousehold");
  // A list of your own works without Apple sign-in; inviting and joining need it.
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const uid = request.auth.uid;
  return ensureHousehold(getFirestore(), uid, cleanMemberName(request.data?.name));
});

/**
 * A link to join the shopper's household: https://chuckwagon-ebbcc.web.app/h/{code}, good for a week.
 * Data: { name? }. Returns { code, url, expiresAt }.
 */
export const householdInviteLink = onCall(async (request) => {
  requireApp(request, "householdInviteLink");
  const uid = requireAppleUser(request);
  const db = getFirestore();
  const mine = db.collection("usage").doc(`${uid}_${today()}`);
  await db.runTransaction(async (tx) => {
    const m = await tx.get(mine);
    if (((m.get("householdInvites") as number | undefined) ?? 0) >= HOUSEHOLD_LIMITS.invitesPerUserPerDay) {
      throw new HttpsError("resource-exhausted", "You've made a lot of invite links today. Try again tomorrow.");
    }
    tx.set(mine, { uid, day: today(), householdInvites: FieldValue.increment(1) }, { merge: true });
  });
  try {
    const { code, expiresAt } = await createInvite(db, uid, cleanMemberName(request.data?.name));
    logger.info("Household invite made", { uid });
    return { code, url: `https://${SHARE_HOST}/h/${code}`, expiresAt };
  } catch (err) {
    householdHttpsError(err);
  }
});

/** Who an invite is from, so the app can ask "Join Bobby's list?". Data: { code }. Returns { fromName, members }. */
export const householdInviteInfo = onCall(async (request) => {
  requireApp(request, "householdInviteInfo");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const code = String(request.data?.code ?? "");
  if (!INVITE_CODE.test(code)) throw new HttpsError("invalid-argument", "That invite link isn't valid.");
  try {
    return await describeInvite(getFirestore(), code);
  } catch (err) {
    householdHttpsError(err);
  }
});

/** Joins a household from an invite. Data: { code, name? }. Returns { householdId, members }. */
export const joinHouseholdInvite = onCall(async (request) => {
  requireApp(request, "joinHouseholdInvite");
  const uid = requireAppleUser(request);
  const code = String(request.data?.code ?? "");
  if (!INVITE_CODE.test(code)) throw new HttpsError("invalid-argument", "That invite link isn't valid.");
  try {
    const joined = await joinHousehold(getFirestore(), uid, code, cleanMemberName(request.data?.name));
    logger.info("Joined household", { uid, householdId: joined.householdId, members: joined.members.length });
    return joined;
  } catch (err) {
    householdHttpsError(err);
  }
});

/** Barcode lookups per shopper per day (each is cached, so repeats are free). */
const BARCODE_LOOKUPS_PER_DAY = 60;

/**
 * Shopping list barcode scan (barcodes.ts): the product's name with brand and size.
 * Data: { code } (UPC or EAN digits). Returns { code, found, name, brand, size }.
 */
export const barcodeProduct = onCall(async (request) => {
  requireApp(request, "barcodeProduct");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  const code = normalizeBarcode(request.data?.code);
  if (!code) throw new HttpsError("invalid-argument", "That doesn't look like a product barcode.");
  const db = getFirestore();
  const uid = request.auth.uid;
  const mine = db.collection("usage").doc(`${uid}_${today()}`);
  await db.runTransaction(async (tx) => {
    const m = await tx.get(mine);
    if (((m.get("barcodeLookups") as number | undefined) ?? 0) >= BARCODE_LOOKUPS_PER_DAY) {
      throw new HttpsError("resource-exhausted", "You've scanned a lot of barcodes today. Type the item's name instead, or try again tomorrow.");
    }
    tx.set(mine, { uid, day: today(), barcodeLookups: FieldValue.increment(1) }, { merge: true });
  });
  const product = await lookupBarcode(db, code);
  return { code, found: !!product, name: product?.name ?? "", brand: product?.brand ?? "", size: product?.size ?? "" };
});

/** Each compare is a few small Haiku calls (about a cent for a long list at 5 stores). */
const COMPARE_PER_DAY = { perUser: 10, allUsers: 300 };

/**
 * "Compare prices" on the shopping list (comparePrices.ts).
 * Data: { storeIds: string[] (up to 5), items: [{ text, note }] (up to 40) }.
 * Returns { stores: [{ storeId, storeName, chain, priced, total }], items: [{ text, prices: [...], coupons: [{ storeId, name, text, savings, clip, priceAfter }] }] }.
 */
export const compareShoppingList = onCall(
  { secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 120, memory: "512MiB" },
  async (request) => {
    requireApp(request, "compareShoppingList");
    if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
    const raw = (request.data ?? {}) as { storeIds?: unknown; items?: unknown };
    const storeIds = Array.isArray(raw.storeIds)
      ? [...new Set(raw.storeIds.filter((s): s is string => typeof s === "string" && /^[\w.-]{1,80}$/.test(s)))]
      : [];
    const items = Array.isArray(raw.items)
      ? raw.items
          .map((i) => ({
            text: String((i as { text?: unknown })?.text ?? "").trim().slice(0, 120),
            note: String((i as { note?: unknown })?.note ?? "").trim().slice(0, 120),
          }))
          .filter((i) => i.text)
      : [];
    if (!storeIds.length || !items.length) throw new HttpsError("invalid-argument", "Send at least one store and one item");
    if (storeIds.length > COMPARE_LIMITS.maxStores || items.length > COMPARE_LIMITS.maxItems) {
      throw new HttpsError("invalid-argument", `Compare up to ${COMPARE_LIMITS.maxItems} items at ${COMPARE_LIMITS.maxStores} stores at a time.`);
    }
    const db = getFirestore();
    const uid = request.auth.uid;
    const day = today();
    const mine = db.collection("usage").doc(`${uid}_${day}`);
    const everyone = db.collection("usage").doc(`all_${day}`);
    await db.runTransaction(async (tx) => {
      const [m, e] = await Promise.all([tx.get(mine), tx.get(everyone)]);
      if (((m.get("compares") as number | undefined) ?? 0) >= COMPARE_PER_DAY.perUser) {
        throw new HttpsError("resource-exhausted", `You've compared prices ${COMPARE_PER_DAY.perUser} times today. Try again tomorrow.`);
      }
      if (((e.get("compares") as number | undefined) ?? 0) >= COMPARE_PER_DAY.allUsers) {
        throw new HttpsError("resource-exhausted", "Price checks are extra busy today. Please try again tomorrow.");
      }
      tx.set(mine, { uid, day, compares: FieldValue.increment(1) }, { merge: true });
      tx.set(everyone, { day, compares: FieldValue.increment(1) }, { merge: true });
    });
    const result = await compareListPrices(db, new Anthropic({ apiKey: ANTHROPIC_API_KEY.value() }), storeIds, items);
    logger.info("List prices compared", {
      uid,
      stores: result.stores.map((s) => `${s.storeId}:${s.priced}`),
      items: items.length,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    });
    return { stores: result.stores, items: result.items };
  }
);

/** Leaves the shopper's household. The last one out removes the list. */
export const leaveHouseholdList = onCall(async (request) => {
  requireApp(request, "leaveHouseholdList");
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first");
  await leaveHousehold(getFirestore(), request.auth.uid);
  return { ok: true };
});

/**
 * Thanks shoppers for scanning: each new receipt or ad page (3+ prices, not scanned before) adds one
 * everyday plan for today (up to LIMITS.bonusPerDay), and every 3rd earns a free Chef's pick.
 */
async function rewardReceipt(db: Firestore, uid: string, day: string, duplicate: boolean, prices: number) {
  const userRef = db.collection("users").doc(uid);
  const mine = db.collection("usage").doc(`${uid}_${day}`);
  if (duplicate || prices < 3) {
    return { earned: false, reason: duplicate ? "already-scanned" : "too-few-prices", extraPlansToday: 0, chefPickCredits: null, receiptsToNextChefPick: null };
  }
  return db.runTransaction(async (tx) => {
    const [user, m] = await Promise.all([tx.get(userRef), tx.get(mine)]);
    const count = ((user.get("receiptCount") as number | undefined) ?? 0) + 1;
    const earnsPick = count % LIMITS.receiptsPerChefPick === 0;
    const credits = ((user.get("chefPickCredits") as number | undefined) ?? 0) + (earnsPick ? 1 : 0);
    const bonus = Math.min(((m.get("bonus") as number | undefined) ?? 0) + 1, LIMITS.bonusPerDay);
    tx.set(userRef, { receiptCount: count, chefPickCredits: credits }, { merge: true });
    tx.set(mine, { uid, day, bonus }, { merge: true });
    return {
      earned: true,
      reason: null,
      extraPlansToday: bonus,
      chefPickCredits: credits,
      earnedChefPick: earnsPick,
      receiptsToNextChefPick: LIMITS.receiptsPerChefPick - (count % LIMITS.receiptsPerChefPick),
    };
  });
}

// Send to cart: Kroger sign-in and Instacart shopping lists (see cart.ts).
export { krogerConnectUrl, krogerCallback, krogerAccessToken, krogerDisconnect, instacartShoppingList } from "./cart";

// Per-serving macros for meals, and the endpoint Bloom Circle reads them from (mealMacros.ts).
export { addPlanMacros, bloomMeals } from "./mealMacros";

/**
 * Weekly store price file (priceFile.ts). The owner uploads it at /prices (hosting/prices.html);
 * the owner's bot can POST it here too. Needs the private upload code PRICE_IMPORT_TOKEN (repo
 * secret, written by the deploy workflow). With no code set, this is off.
 *   POST /api/import-prices?check=1&force=1&name=file.json   Authorization: Bearer <code>   body: the JSON file
 * check=1 only shows what would load. force=1 loads a file older than the last one loaded.
 */
const PRICE_IMPORT_TOKEN = defineString("PRICE_IMPORT_TOKEN", { default: "" });

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const importPrices = onRequest({ memory: "512MiB", timeoutSeconds: 120, maxInstances: 1 }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.status(405).type("text/plain").send("POST the price file");
    return;
  }
  const expected = PRICE_IMPORT_TOKEN.value().trim();
  const given = String(req.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (expected.length < 16) {
    res.status(503).type("text/plain").send("Price upload isn't set up yet (no PRICE_IMPORT_TOKEN).");
    return;
  }
  if (!tokenMatches(given, expected)) {
    logger.warn("Price import refused: wrong upload code");
    res.status(401).type("text/plain").send("Wrong upload code.");
    return;
  }
  const check = req.query.check === "1";
  const force = req.query.force === "1";
  const fileName = String(req.query.name ?? "upload.json").replace(/[^\w.-]/g, "_").slice(0, 80);
  try {
    const body: unknown =
      req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)
        ? req.body
        : JSON.parse((req.rawBody ?? Buffer.from("")).toString("utf8"));
    const file = checkPriceFile(body);
    const db = getFirestore();
    if (!check && !force) {
      const last = await lastImported(db);
      if (last && Date.parse(file.generated_at) < Date.parse(last.generatedAt)) {
        res.status(409).type("text/plain").send(
          `This file (made ${file.generated_at}) is older than ${last.file} (made ${last.generatedAt}), which is already loaded. Tick "Load it even if it's older" to load it anyway.`
        );
        return;
      }
    }
    const results = await importPriceFile(db, file, "77437", fileName, !check);
    logger.info("Price file", { check, fileName, stores: results.map((r) => `${r.storeId ?? r.name}: ${r.skipped ?? r.added}`) });
    res.type("text/plain").send(summarize(results, fileName, file.generated_at, check, 15));
  } catch (err) {
    logger.warn("Price import failed", { message: (err as Error).message });
    res.status(400).type("text/plain").send(`Couldn't load this file: ${(err as Error).message}`);
  }
});
