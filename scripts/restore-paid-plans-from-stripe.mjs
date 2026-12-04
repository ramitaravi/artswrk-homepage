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

// Live product IDs (see server/stripe-products.ts). Override via env if needed.
const PRO_PRODUCT = process.env.RESTORE_ARTIST_PRO_PRODUCT_ID || "prod_OvKXdVHLUpHLCn";
const BASIC_PRODUCT = process.env.RESTORE_ARTIST_BASIC_PRODUCT_ID || "prod_Qcyd0J11o6fNHz";
// Statuses where the artist is still entitled to the plan.
const ENTITLED = new Set(["active", "trialing", "past_due"]);

if (!process.env.STRIPE_SECRET_KEY || !process.env.DATABASE_URL) {
  console.error("Missing STRIPE_SECRET_KEY or DATABASE_URL.");
  process.exit(1);
}
const key = process.env.STRIPE_SECRET_KEY;
if (!/^(sk|rk)_live_/.test(key) && !args.has("--allow-test-key")) {
  console.error("STRIPE_SECRET_KEY is not a live key. Production repair needs live Stripe data (or pass --allow-test-key for staging).");
  process.exit(1);
}
const SNAPSHOT_URL = process.env.SNAPSHOT_DATABASE_URL || null;
if (FIX_BASIC && !SNAPSHOT_URL && !NO_SNAPSHOT) {
  console.error("--fix-basic needs SNAPSHOT_DATABASE_URL (preferred) or an explicit --no-snapshot.");
  process.exit(1);
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL, timezone: "Z" });
const snap = SNAPSHOT_URL ? await mysql.createConnection({ uri: SNAPSHOT_URL, timezone: "Z" }) : null;

const norm = (e) => (e ? String(e).trim().toLowerCase() : null);
const rank = { basic: 1, pro: 2 };

// ── 1. Stripe: live Artist PRO / Basic entitlements ──────────────────────────
const byEmail = new Map();
const byCustomer = new Map();
const allSubs = [];
for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100, expand: ["data.customer"] })) {
  if (!ENTITLED.has(sub.status)) continue;
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  const email = typeof sub.customer === "object" && !sub.customer.deleted ? norm(sub.customer.email) : null;
  for (const item of sub.items.data) {
    const product = typeof item.price.product === "string" ? item.price.product : item.price.product?.id;
    const plan = product === PRO_PRODUCT ? "pro" : product === BASIC_PRODUCT ? "basic" : null;
    if (!plan) continue;
    const ent = { plan, subscriptionId: sub.id, priceId: item.price.id, status: sub.status, customerId, email };
    allSubs.push(ent);
    for (const [map, key] of [[byEmail, email], [byCustomer, customerId]]) {
      if (!key) continue;
      const prev = map.get(key);
      if (!prev || rank[plan] > rank[prev.plan]) map.set(key, ent);
    }
  }
}
const proSubs = allSubs.filter((s) => s.plan === "pro").length;
const basicSubs = allSubs.filter((s) => s.plan === "basic").length;
console.log(`Stripe live subscriptions: ${proSubs} Artist PRO, ${basicSubs} Artist Basic.`);

// ── 2. Our Artist accounts ───────────────────────────────────────────────────
const [artists] = await conn.execute(
  `SELECT id, email, stripeCustomerId, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId
     FROM users WHERE userRole = 'Artist' AND deactivatedAt IS NULL`,
);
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
    if (!(isPro && u.planTier === "artist_pro")) changes.push({ ...base, action: "restore_pro", after: "artist_pro", ent });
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
  await conn.execute(
    `CREATE TABLE ${backup} AS SELECT id, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, artistStripeProductId
       FROM users WHERE userRole = 'Artist'`,
  );
  console.log(`\nBackup table created: ${backup} (undo source).`);
  for (const c of changes) {
    if (c.action === "restore_pro") {
      await conn.execute(
        `UPDATE users SET artswrkPro = 1, planTier = 'artist_pro', stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = ? WHERE id = ?`,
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
