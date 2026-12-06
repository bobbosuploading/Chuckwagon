/**
 * Loads a weekly store price file (see priceFile.ts) from a computer, or checks one.
 * Usually files are uploaded at /prices instead; this is for testing.
 * PRICE_FILE = path to the JSON file. COUPON_FILE (optional) = the separate H-E-B coupon file.
 * HOME_ZIP (default 77437).
 * DRY_RUN=1 shows what would load without writing (and without reading Firestore unless
 * GOOGLE_APPLICATION_CREDENTIALS is set). FORCE=1 loads a file older than the last one loaded.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { attachCoupons, checkPriceFile, importPriceFile, lastImported, summarize } from "./priceFile";

async function main() {
  const path = process.env.PRICE_FILE;
  if (!path) throw new Error("Set PRICE_FILE to the file to load");
  const homeZip = process.env.HOME_ZIP || "77437";
  const dryRun = process.env.DRY_RUN === "1";
  const file = checkPriceFile(JSON.parse(readFileSync(path, "utf8")));
  const name = basename(path);
  if (process.env.COUPON_FILE) attachCoupons(file, JSON.parse(readFileSync(process.env.COUPON_FILE, "utf8")));

  const canRead = !dryRun || !!process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (canRead) initializeApp();
  const db = canRead ? getFirestore() : null;
  if (db && !dryRun && process.env.FORCE !== "1") {
    const last = await lastImported(db);
    if (last && Date.parse(file.generated_at) < Date.parse(last.generatedAt)) {
      throw new Error(`${name} (${file.generated_at}) is older than ${last.file} (${last.generatedAt}), already loaded. Use FORCE=1 to load it anyway.`);
    }
  }
  const results = await importPriceFile(db, file, homeZip, name, !dryRun);
  console.log(summarize(results, name, file.generated_at, dryRun));
  if (results.every((r) => r.skipped)) throw new Error("Nothing in this file could be loaded");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
