#!/usr/bin/env node
/**
 * RESTORE ARTIST PAID PLANS FROM STRIPE
 * ─────────────────────────────────────────────────────────────────────────────
 * One-time repair after the Bubble sync overwrote artswrkPro / artswrkBasic
 * (Dec 2026). Stripe is the source of truth: every artist with a live Artist
 * PRO or Basic subscription gets that plan back in our database.
 *
 * Safe by design:
 *   - DRY RUN by default. Prints what it would change and writes a CSV.
 *     Nothing is written unless you pass --apply.
 *   - Only UPGRADES. It never removes PRO/Basic from anyone.
 *   - Matches users by stripeCustomerId on Artist accounts only.
 *
 * Usage (needs the production env vars DATABASE_URL and STRIPE_SECRET_KEY):
 *   node scripts/restore-paid-plans-from-stripe.mjs            # dry run
 *   node scripts/restore-paid-plans-from-stripe.mjs --apply    # write changes
 */
import Stripe from "stripe";
import mysql from "mysql2/promise";
import fs from "fs";

const APPLY = process.argv.includes("--apply");

// Live product IDs (see server/stripe-products.ts). Override via env if needed.
const PRO_PRODUCT = process.env.RESTORE_ARTIST_PRO_PRODUCT_ID || "prod_OvKXdVHLUpHLCn";
const BASIC_PRODUCT = process.env.RESTORE_ARTIST_BASIC_PRODUCT_ID || "prod_Qcyd0J11o6fNHz";

// Statuses where the artist is still entitled to the plan.
const ENTITLED = new Set(["active", "trialing", "past_due"]);

if (!process.env.STRIPE_SECRET_KEY || !process.env.DATABASE_URL) {
  console.error("Missing STRIPE_SECRET_KEY or DATABASE_URL.");
  process.exit(1);
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL, timezone: "Z" });

// 1. Collect entitled subscriptions per Stripe customer (PRO beats Basic).
const byCustomer = new Map();
for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100 })) {
  if (!ENTITLED.has(sub.status)) continue;
  const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
  for (const item of sub.items.data) {
    const product = typeof item.price.product === "string" ? item.price.product : item.price.product?.id;
    const plan = product === PRO_PRODUCT ? "pro" : product === BASIC_PRODUCT ? "basic" : null;
    if (!plan) continue;
    const prev = byCustomer.get(customerId);
    if (!prev || (prev.plan === "basic" && plan === "pro")) {
      byCustomer.set(customerId, { plan, subscriptionId: sub.id, priceId: item.price.id, status: sub.status });
    }
  }
}
console.log(`Stripe: ${byCustomer.size} customers with a live Artist PRO/Basic subscription.`);

// 2. Compare against our users table.
const changes = [];
const unmatched = [];
for (const [customerId, s] of byCustomer) {
  const [rows] = await conn.execute(
    "SELECT id, email, artswrkPro, artswrkBasic, planTier FROM users WHERE stripeCustomerId = ? AND userRole = 'Artist'",
    [customerId],
  );
  if (rows.length === 0) { unmatched.push({ customerId, ...s }); continue; }
  for (const u of rows) {
    const wantTier = s.plan === "pro" ? "artist_pro" : "artist_basic";
    const isCorrect = s.plan === "pro"
      ? u.artswrkPro === 1 && u.planTier === "artist_pro"
      : (u.artswrkBasic === 1 || u.artswrkPro === 1) && (u.planTier === "artist_basic" || u.planTier === "artist_pro");
    if (isCorrect) continue;
    changes.push({
      userId: u.id, email: u.email, customerId, plan: s.plan, status: s.status,
      before: `pro=${u.artswrkPro} basic=${u.artswrkBasic} tier=${u.planTier}`,
      wantTier, subscriptionId: s.subscriptionId, priceId: s.priceId,
    });
  }
}

console.log(`\n${changes.length} artist accounts need their plan restored:`);
for (const c of changes) console.log(`  #${c.userId} ${c.email}  ${c.before}  ->  ${c.wantTier} (${c.status})`);
if (unmatched.length) {
  console.log(`\n${unmatched.length} live Stripe subscribers have no matching Artist account (check by hand):`);
  for (const u of unmatched) console.log(`  ${u.customerId}  ${u.plan}  ${u.subscriptionId}`);
}

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const csv = ["userId,email,customerId,plan,status,before,after,subscriptionId",
  ...changes.map((c) => [c.userId, c.email, c.customerId, c.plan, c.status, c.before, c.wantTier, c.subscriptionId]
    .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(","))].join("\n");
const csvPath = `restore-paid-plans-${APPLY ? "applied" : "dryrun"}-${stamp}.csv`;
fs.writeFileSync(csvPath, csv);
console.log(`\nWrote ${csvPath}`);

// 3. Apply (upgrade only).
if (!APPLY) {
  console.log("\nDRY RUN: nothing changed. Re-run with --apply to restore these accounts.");
} else {
  for (const c of changes) {
    if (c.plan === "pro") {
      await conn.execute(
        "UPDATE users SET artswrkPro = 1, planTier = 'artist_pro', stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = ? WHERE id = ?",
        [c.subscriptionId, c.priceId, c.subscriptionId, c.userId],
      );
    } else {
      await conn.execute(
        "UPDATE users SET artswrkBasic = 1, planTier = 'artist_basic', stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = ? WHERE id = ? AND artswrkPro = 0",
        [c.subscriptionId, c.priceId, c.subscriptionId, c.userId],
      );
    }
  }
  console.log(`\nRestored ${changes.length} accounts.`);
}

await conn.end();
