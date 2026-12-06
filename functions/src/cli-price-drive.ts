/**
 * Loads the weekly store price file straight from Google Drive (GitHub Actions, weekly).
 * The owner's bot overwrites grocery_deals_latest.json in a Drive folder every Wednesday;
 * the folder is shared (Viewer) with the Firebase service account, which reads it here.
 * A file that's already loaded (same generated_at) is skipped quietly, so this can run
 * several times a week. See priceFile.ts for how the deals are loaded.
 *
 * H-E-B's digital coupons come in a second file (heb_digital_coupons_latest.json), read the same
 * way and added to the H-E-B store; the run goes on without them if it's missing.
 *
 * DRIVE_FILE_NAME (default grocery_deals_latest.json), DRIVE_COUPON_FILE_NAME (default
 * heb_digital_coupons_latest.json). HOME_ZIP (default 77437).
 * DRY_RUN=1 shows what would load without writing.
 * GOOGLE_APPLICATION_CREDENTIALS = path to the Firebase service account JSON file.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { GoogleAuth } from "google-auth-library";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { attachCoupons, checkPriceFile, CouponFile, importPriceFile, lastImported, summarize } from "./priceFile";

const DRIVE = "https://www.googleapis.com/drive/v3/files";

async function main() {
  const fileName = process.env.DRIVE_FILE_NAME || "grocery_deals_latest.json";
  const homeZip = process.env.HOME_ZIP || "77437";
  const dryRun = process.env.DRY_RUN === "1";
  const keyPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!keyPath) throw new Error("Set GOOGLE_APPLICATION_CREDENTIALS");
  const account = (JSON.parse(readFileSync(keyPath, "utf8")) as { client_email?: string }).client_email ?? "the service account";

  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/drive.readonly"] });
  const client = await auth.getClient();
  const fetchNewest = async (name: string) => {
    const q = `name = '${name.replace(/'/g, "\\'")}' and trashed = false`;
    const list = await client.request<{ files: { id: string; name: string; modifiedTime: string }[] }>({
      url: `${DRIVE}?q=${encodeURIComponent(q)}&orderBy=modifiedTime desc&pageSize=5&fields=files(id,name,modifiedTime)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
    }).catch((err: Error) => {
      if (/has not been used|is disabled/i.test(err.message)) {
        throw new Error(`The Google Drive API is off for this Firebase project. Turn it on: https://console.cloud.google.com/apis/library/drive.googleapis.com?project=chuckwagon-ebbcc`);
      }
      throw err;
    });
    const found = list.data.files?.[0];
    if (!found) return null;
    const res = await client.request<string>({ url: `${DRIVE}/${found.id}?alt=media&supportsAllDrives=true`, responseType: "text" });
    return { found, text: res.data };
  };
  const main = await fetchNewest(fileName);
  if (!main) {
    throw new Error(`No ${fileName} is shared with ${account}. In Google Drive, share the "Grocery Deals" folder with that address as a Viewer.`);
  }
  const { found } = main;
  const res = { data: main.text };
  const file = checkPriceFile(JSON.parse(res.data));
  const couponName = process.env.DRIVE_COUPON_FILE_NAME || "heb_digital_coupons_latest.json";
  let couponsAt: string | null = null;
  let couponNote = `No ${couponName} found; loading without the coupon list.`;
  try {
    const c = await fetchNewest(couponName);
    if (c) {
      const coupons = JSON.parse(c.text) as CouponFile;
      const n = attachCoupons(file, coupons);
      couponsAt = coupons.retrieved_at ?? c.found.modifiedTime;
      couponNote = `Coupons: ${n} from ${c.found.name} (${coupons.store}, retrieved ${couponsAt}).`;
    }
  } catch (err) {
    couponNote = `Couldn't read ${couponName}, loading without it: ${(err as Error).message}`;
  }

  initializeApp();
  const db = getFirestore();
  const last = await lastImported(db);
  if (last && Date.parse(file.generated_at) <= Date.parse(last.generatedAt) && couponsAt === last.couponsAt) {
    const text = `Already loaded: ${fileName} (made ${file.generated_at}); last loaded ${last.file} (made ${last.generatedAt}). Nothing to do.`;
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
    return;
  }
  // Name it by the file's date, so the run log says which week it was.
  const name = `grocery_deals_${file.generated_at.slice(0, 10)}.json`;
  const results = await importPriceFile(db, file, homeZip, name, !dryRun, couponsAt);
  const text = `From Drive: ${found.name}, changed ${found.modifiedTime}\n${couponNote}\n` + summarize(results, name, file.generated_at, dryRun);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + text + "\n```\n");
  if (results.every((r) => r.skipped)) throw new Error("Nothing in this file could be loaded");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
