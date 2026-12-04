#!/usr/bin/env node
/**
 * RECONCILE ARTIST PLANS WITH STRIPE  (incident of 3 Dec 2026)
 * ─────────────────────────────────────────────────────────────────────────────
 * A bulk write from Bubble data left ~133 paying PRO artists marked Basic and
 * ~4,994 artists marked Basic, most of whom never paid. Stripe is the source
 * of truth for paid plans. Runbook: docs/incident-2026-12-03-plan-reconcile.md
 *
 * What it does:
 *   PRO fix   (always):       live Stripe PRO subscriber, not PRO in DB  -> artist_pro
 *   Basic up  (always):       live Stripe Basic subscriber, not Basic    -> artist_basic
 *   Basic fix (--fix-basic):  Basic in DB, no live Stripe PRO/Basic sub  -> artist_free
 *       - With SNAPSHOT_DATABASE_URL (a copy of the DB from before the
 *         incident): only reverts accounts that were NOT Basic/PRO in the
 *         snapshot. Anyone who was Basic before is left alone (comps, legacy).
 *       - Without a snapshot: requires --no-snapshot. Accounts that carry any
 *         Stripe subscription/price ID are held for manual review, not reverted.
 *
 * Safety:
 *   - DRY RUN by default. Writes nothing unless --apply is passed.
 *   - Matches Artist accounts by Stripe customer email first, then by
 *     stripeCustomerId (a customer-ID-only join caused the 12 Nov incident).
 *   - Never touches a live Stripe subscriber's access downward.
 *   - Ambiguous matches are HELD, never written: an email shared by more than
 *     one Artist account, a Stripe customer ID shared by more than one, or an
 *     account whose email and customer ID point at different subscriptions
 *     with different plans.
 *   - Refuses to run with a non-live Stripe key (unless --allow-test-key).
 *   - On --apply, first copies every Artist row's plan columns into a backup
 *     table (users_plan_backup_<timestamp>) so the whole run can be undone.
 *   - Writes a CSV of every proposed change (contains emails: not committed).
 *
 * Usage (needs production DATABASE_URL and STRIPE_SECRET_KEY):
 *   node scripts/restore-paid-plans-from-stripe.mjs                          # dry run, PRO only
 *   node scripts/restore-paid-plans-from-stripe.mjs --fix-basic              # dry run, PRO + Basic (needs snapshot or --no-snapshot)
 *   node scripts/restore-paid-plans-from-stripe.mjs --fix-basic --apply      # write it
 */
import Stripe from "stripe";
import mysql from "mysql2/promise";
import fs from "fs";

const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const FIX_BASIC = args.has("--fix-basic");
const NO_SNAPSHOT = args.has("--no-snapshot");
/*
 * --stripe-is-truth: Ramita's rule, 2026-12-04 — "only people with a live
 * Stripe subscription should have basic; everyone else can be downgraded to
 * free." Sends every Basic artist with no live Stripe Basic or PRO entitlement
 * to artist_free, overriding the four hold buckets below: comps the
 * pre-incident leads mirror identifies, artists whose pre-incident plan is
 * unknown, lapsed subscribers still holding a dead subscription ID, and rows
 * the incident write never touched. The ambiguity quarantine above it still
 * applies — a shared email or customer ID is held, never written.
 */
const STRIPE_IS_TRUTH = args.has("--stripe-is-truth");
/*
 * INCIDENT_WINDOW ("<from>,<to>", UTC): restrict Basic reverts to rows the
 * incident write actually touched. Preferred over --no-snapshot once a
 * snapshot is impossible — TiDB's GC safe point passed 2026-12-04 15:48 UTC,
 * so AS OF TIMESTAMP can no longer reach before the 3 Dec write. A Basic row
 * outside the window was already Basic beforehand, so it is a comp or legacy
 * account. Caveat: updatedAt moves on any later edit, so a touched row edited
 * since has drifted out of the window and will be held rather than reverted —
 * that errs toward keeping access.
 */
const WINDOW = process.env.INCIDENT_WINDOW
  ? process.env.INCIDENT_WINDOW.split(",").map((t) => Date.parse(t.trim() + "Z"))
  : null;
if (WINDOW && (WINDOW.length !== 2 || WINDOW.some(Number.isNaN))) {
  console.error('INCIDENT_WINDOW must be "YYYY-MM-DD HH:MM:SS,YYYY-MM-DD HH:MM:SS" in UTC.');
  process.exit(1);
}

// Live product IDs (see server/stripe-products.ts). Override via env if needed.
const PRO_PRODUCT = process.env.RESTORE_ARTIST_PRO_PRODUCT_ID || "prod_OvKXdVHLUpHLCn";
const BASIC_PRODUCT = process.env.RESTORE_ARTIST_BASIC_PRODUCT_ID || "prod_Qcyd0J11o6fNHz";
// Statuses where the artist is still entitled to the plan.
const ENTITLED = new Set(["active", "trialing", "past_due"]);

/*
 * STRIPE_ENTITLEMENTS_FILE satisfies the live-Stripe requirement without a
 * live key in the environment. Artswrk's shared .env carries only sk_test by
 * policy, so subscriptions.list() cannot run from a developer machine at all.
 * Point this at a JSON array of
 *   { plan, subscriptionId, priceId, status, customerId, email }
 * pulled through an authorised live Stripe client and the reconcile logic below
 * is identical — it just skips the API walk. This is how the 2026-12-04 repair
 * was actually run.
 *
 * Pull it per PRICE and include EVERY price on both products: ARTIST_PRO has an
 * inactive $10.99/mo price and ARTIST_BASIC has two legacy prices ($20/yr,
 * $1.99/mo) still carrying live subscribers. Filtering to the two prices the
 * app currently sells silently drops them.
 */
const ENTITLEMENTS_FILE = process.env.STRIPE_ENTITLEMENTS_FILE || null;
if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL.");
  process.exit(1);
}
if (!ENTITLEMENTS_FILE) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    console.error("Missing STRIPE_SECRET_KEY (or set STRIPE_ENTITLEMENTS_FILE).");
    process.exit(1);
  }
  if (!/^(sk|rk)_live_/.test(key) && !args.has("--allow-test-key")) {
    console.error("STRIPE_SECRET_KEY is not a live key. Production repair needs live Stripe data (or pass --allow-test-key for staging).");
    process.exit(1);
  }
}
const SNAPSHOT_URL = process.env.SNAPSHOT_DATABASE_URL || null;
if (FIX_BASIC && !SNAPSHOT_URL && !WINDOW && !STRIPE_IS_TRUTH && !NO_SNAPSHOT) {
  console.error("--fix-basic needs SNAPSHOT_DATABASE_URL, INCIDENT_WINDOW, --stripe-is-truth, or an explicit --no-snapshot.");
  process.exit(1);
}

const stripe = ENTITLEMENTS_FILE ? null : new Stripe(process.env.STRIPE_SECRET_KEY);
const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL, timezone: "Z" });
const snap = SNAPSHOT_URL ? await mysql.createConnection({ uri: SNAPSHOT_URL, timezone: "Z" }) : null;

const norm = (e) => (e ? String(e).trim().toLowerCase() : null);
const rank = { basic: 1, pro: 2 };

// ── 1. Stripe: live Artist PRO / Basic entitlements ──────────────────────────
const byEmail = new Map();
const byCustomer = new Map();
const allSubs = [];
const record = (ent) => {
  allSubs.push(ent);
  for (const [map, k] of [[byEmail, ent.email], [byCustomer, ent.customerId]]) {
    if (!k) continue;
    const prev = map.get(k);
    if (!prev || rank[ent.plan] > rank[prev.plan]) map.set(k, ent);
  }
};

if (ENTITLEMENTS_FILE) {
  const loaded = JSON.parse(fs.readFileSync(ENTITLEMENTS_FILE, "utf8"));
  for (const e of loaded) {
    if (!ENTITLED.has(e.status)) continue;
    if (e.plan !== "pro" && e.plan !== "basic") continue;
    record({ ...e, email: norm(e.email) });
  }
  console.log(`Loaded ${allSubs.length} live entitlement(s) from ${ENTITLEMENTS_FILE}.`);
} else {
  for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100, expand: ["data.customer"] })) {
    if (!ENTITLED.has(sub.status)) continue;
    const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
    const email = typeof sub.customer === "object" && !sub.customer.deleted ? norm(sub.customer.email) : null;
    for (const item of sub.items.data) {
      const product = typeof item.price.product === "string" ? item.price.product : item.price.product?.id;
      const plan = product === PRO_PRODUCT ? "pro" : product === BASIC_PRODUCT ? "basic" : null;
      if (!plan) continue;
      record({ plan, subscriptionId: sub.id, priceId: item.price.id, status: sub.status, customerId, email });
    }
  }
}
const proSubs = allSubs.filter((s) => s.plan === "pro").length;
const basicSubs = allSubs.filter((s) => s.plan === "basic").length;
console.log(`Stripe live subscriptions: ${proSubs} Artist PRO, ${basicSubs} Artist Basic.`);

// ── 2. Our Artist accounts ───────────────────────────────────────────────────
const [artists] = await conn.execute(
  `SELECT id, email, stripeCustomerId, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, updatedAt
     FROM users WHERE userRole = 'Artist' AND deactivatedAt IS NULL`,
);
/*
 * PRE_INCIDENT_LEADS_CUTOFF (UTC): pre-incident artswrkBasic, read from
 * leads_contacts rows stamped before the cutoff. The 3 Dec Brevo leads sync
 * ran 13:17-18:54 UTC, straddling the 18:02 write, so rows it stamped earlier
 * preserve each artist's plan as it was beforehand. Keyed by email because
 * leads_contacts stores no user id.
 */
const preBasic = process.env.PRE_INCIDENT_LEADS_CUTOFF ? new Map() : null;
if (preBasic) {
  const [pre] = await conn.execute(
    `SELECT LOWER(TRIM(email)) e, artswrkBasic FROM leads_contacts WHERE updatedAt < ?`,
    [process.env.PRE_INCIDENT_LEADS_CUTOFF],
  );
  for (const r of pre) if (r.e) preBasic.set(r.e, r.artswrkBasic === 1 ? 1 : 0);
  console.log(`Pre-incident leads mirror: ${preBasic.size} artist(s) with a known plan before ${process.env.PRE_INCIDENT_LEADS_CUTOFF}.`);
}

const snapById = new Map();
if (snap) {
  const [rows] = await snap.execute(`SELECT id, artswrkPro, artswrkBasic, planTier FROM users WHERE userRole = 'Artist'`);
  for (const r of rows) snapById.set(r.id, r);
  console.log(`Snapshot loaded: ${rows.length} Artist rows.`);
}

const emailCount = new Map();
const custCount = new Map();
for (const u of artists) {
  const e = norm(u.email);
  if (e) emailCount.set(e, (emailCount.get(e) ?? 0) + 1);
  if (u.stripeCustomerId) custCount.set(u.stripeCustomerId, (custCount.get(u.stripeCustomerId) ?? 0) + 1);
}

const changes = [];
const held = [];
const matchedSubs = new Set();
for (const u of artists) {
  const e = norm(u.email);
  const byE = e ? byEmail.get(e) : undefined;
  const byC = u.stripeCustomerId ? byCustomer.get(u.stripeCustomerId) : undefined;
  const pre = { userId: u.id, email: u.email, before: `pro=${u.artswrkPro} basic=${u.artswrkBasic} tier=${u.planTier}` };
  if (byE && emailCount.get(e) > 1) {
    held.push({ ...pre, reason: `email shared by ${emailCount.get(e)} Artist accounts; live ${byE.plan} sub ${byE.subscriptionId}` });
    matchedSubs.add(byE.subscriptionId);
    continue;
  }
  if (!byE && byC && custCount.get(u.stripeCustomerId) > 1) {
    held.push({ ...pre, reason: `Stripe customer ${u.stripeCustomerId} shared by ${custCount.get(u.stripeCustomerId)} Artist accounts` });
    matchedSubs.add(byC.subscriptionId);
    continue;
  }
  if (byE && byC && byE.subscriptionId !== byC.subscriptionId && byE.plan !== byC.plan) {
    held.push({ ...pre, reason: `email -> ${byE.plan} ${byE.subscriptionId}, customer ID -> ${byC.plan} ${byC.subscriptionId}` });
    matchedSubs.add(byE.subscriptionId); matchedSubs.add(byC.subscriptionId);
    continue;
  }
  const ent = byE ?? byC;
  if (ent) matchedSubs.add(ent.subscriptionId);
  const isPro = u.artswrkPro === 1;
  const isBasic = u.artswrkBasic === 1 || u.planTier === "artist_basic";
  const base = { userId: u.id, email: u.email, before: `pro=${u.artswrkPro} basic=${u.artswrkBasic} tier=${u.planTier}` };

  if (ent?.plan === "pro") {
    // u.artswrkBasic === 1 counts as needing the fix: the write below clears it,
    // so a row left pro=1/basic=1 by the incident must not be skipped here.
    if (!(isPro && u.artswrkBasic !== 1 && u.planTier === "artist_pro")) {
      changes.push({ ...base, action: "restore_pro", after: "artist_pro", ent });
    }
    continue;
  }
  if (ent?.plan === "basic") {
    if (!(u.artswrkBasic === 1 && u.planTier === "artist_basic") && !isPro) {
      changes.push({ ...base, action: "restore_basic", after: "artist_basic", ent });
    }
    continue;
  }
  // No live Stripe subscription from here on.
  if (!FIX_BASIC || isPro || !isBasic) continue;
  if (STRIPE_IS_TRUTH) {
    changes.push({ ...base, action: "revert_false_basic", after: "artist_free", ent: null });
    continue;
  }
  if (WINDOW) {
    const t = u.updatedAt ? new Date(u.updatedAt).getTime() : null;
    if (t === null || t < WINDOW[0] || t >= WINDOW[1]) {
      held.push({ ...base, reason: "Basic but untouched by the incident write (pre-existing comp or legacy): left alone" });
      continue;
    }
    if (u.stripeSubscriptionId || u.stripePriceId) {
      held.push({ ...base, reason: `touched by the incident write but carries Stripe IDs (${u.stripeSubscriptionId ?? ""} ${u.stripePriceId ?? ""}): lapsed subscriber, review by hand` });
      continue;
    }
    /*
     * Require positive proof of having been FREE, not merely the absence of
     * proof of having paid. Measured on the 3 Dec data: 5 of the rows the
     * window rule alone would have reverted were already Basic beforehand —
     * real comps carrying no Stripe subscription. Inferring "did not pay" from
     * a missing record is what went wrong on 12 Nov.
     */
    if (preBasic) {
      const was = preBasic.get(norm(u.email));
      if (was === undefined) {
        held.push({ ...base, reason: "no pre-incident leads row (sync had not reached them): pre-incident plan unknown, review by hand" });
        continue;
      }
      if (was === 1) {
        held.push({ ...base, reason: "leads mirror shows Basic before the incident (comp or legacy): left alone" });
        continue;
      }
    }
    changes.push({ ...base, action: "revert_false_basic", after: "artist_free", ent: null });
    continue;
  }
  if (snap) {
    const s = snapById.get(u.id);
    const wasPaid = s && (s.artswrkBasic === 1 || s.artswrkPro === 1 || s.planTier === "artist_basic" || s.planTier === "artist_pro");
    if (wasPaid) { held.push({ ...base, reason: "Basic/PRO in snapshot (comp or legacy): left alone" }); continue; }
    changes.push({ ...base, action: "revert_false_basic", after: "artist_free", ent: null });
  } else {
    if (u.stripeSubscriptionId || u.stripePriceId) {
      held.push({ ...base, reason: `has Stripe IDs (${u.stripeSubscriptionId ?? ""} ${u.stripePriceId ?? ""}) but no live sub: review by hand` });
      continue;
    }
    changes.push({ ...base, action: "revert_false_basic", after: "artist_free", ent: null });
  }
}
const unmatched = allSubs.filter((s) => !matchedSubs.has(s.subscriptionId));

// ── 3. Report ────────────────────────────────────────────────────────────────
const count = (a) => changes.filter((c) => c.action === a).length;
console.log(`\nProposed changes:`);
console.log(`  restore_pro         ${count("restore_pro")}`);
console.log(`  restore_basic       ${count("restore_basic")}`);
console.log(`  revert_false_basic  ${count("revert_false_basic")}${FIX_BASIC ? "" : "  (pass --fix-basic to include)"}`);
console.log(`  held for review     ${held.length}`);
console.log(`  Stripe subs with no matching Artist account: ${unmatched.length}`);
for (const u of unmatched) console.log(`    ${u.customerId}  ${u.email ?? "(no email)"}  ${u.plan}  ${u.subscriptionId}`);

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const csv = ["action,userId,email,before,after,subscriptionId,stripeStatus,note",
  ...changes.map((c) => [c.action, c.userId, c.email, c.before, c.after, c.ent?.subscriptionId, c.ent?.status, ""].map(q).join(",")),
  ...held.map((h) => ["held", h.userId, h.email, h.before, "", "", "", h.reason].map(q).join(",")),
  ...unmatched.map((u) => ["unmatched_stripe_sub", "", u.email, "", u.plan, u.subscriptionId, u.status, u.customerId].map(q).join(",")),
].join("\n");
const csvPath = `restore-paid-plans-${APPLY ? "applied" : "dryrun"}-${stamp}.csv`;
fs.writeFileSync(csvPath, csv);
console.log(`\nWrote ${csvPath}`);

// ── 4. Apply ─────────────────────────────────────────────────────────────────
if (!APPLY) {
  console.log("\nDRY RUN: nothing changed. Re-run with --apply to write these changes.");
} else {
  const backup = `users_plan_backup_${stamp.replace(/-/g, "")}`;
  // TiDB has no CREATE TABLE ... AS SELECT (err 1105, "not implemented yet"),
  // which aborted the first 2026-12-04 apply attempt. Declare, then fill.
  await conn.execute(
    `CREATE TABLE ${backup} (
       id BIGINT PRIMARY KEY, artswrkPro TINYINT, artswrkBasic TINYINT,
       planTier VARCHAR(64), stripeSubscriptionId VARCHAR(255),
       stripePriceId VARCHAR(255), artistStripeProductId VARCHAR(255))`,
  );
  const [saved] = await conn.execute(
    `INSERT INTO ${backup} (id, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, artistStripeProductId)
       SELECT id, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, artistStripeProductId
         FROM users WHERE userRole = 'Artist'`,
  );
  console.log(`\nBackup table created: ${backup} — ${saved.affectedRows} Artist rows saved (undo source).`);
  if (!saved.affectedRows) {
    console.error("Backup captured 0 rows; refusing to write. Investigate before retrying.");
    process.exit(1);
  }
  for (const c of changes) {
    if (c.action === "restore_pro") {
      await conn.execute(
        `UPDATE users SET artswrkPro = 1, artswrkBasic = 0, planTier = 'artist_pro', stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = ? WHERE id = ?`,
        [c.ent.subscriptionId, c.ent.priceId, c.ent.subscriptionId, c.userId],
      );
    } else if (c.action === "restore_basic") {
      await conn.execute(
        `UPDATE users SET artswrkBasic = 1, planTier = 'artist_basic', stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = ? WHERE id = ? AND artswrkPro = 0`,
        [c.ent.subscriptionId, c.ent.priceId, c.ent.subscriptionId, c.userId],
      );
    } else if (c.action === "revert_false_basic") {
      await conn.execute(
        `UPDATE users SET artswrkBasic = 0, planTier = 'artist_free' WHERE id = ? AND artswrkPro = 0`,
        [c.userId],
      );
    }
  }
  console.log(`Applied ${changes.length} changes. ${held.length} held for review (see CSV).`);
  console.log(`To undo: UPDATE users u JOIN ${backup} b ON b.id = u.id SET u.artswrkPro=b.artswrkPro, u.artswrkBasic=b.artswrkBasic, u.planTier=b.planTier, u.stripeSubscriptionId=b.stripeSubscriptionId, u.stripePriceId=b.stripePriceId, u.artistStripeProductId=b.artistStripeProductId;`);
}

await conn.end();
if (snap) await snap.end();
