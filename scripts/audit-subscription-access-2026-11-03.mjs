/**
 * READ-ONLY drift audit: does DB access match Stripe reality?
 *
 * Answers "is anyone still holding paid access after cancelling or churning?"
 * Writes nothing. Safe to run against production.
 *
 *   node scripts/audit-subscription-access-2026-11-03.mjs
 *
 * Needs: DATABASE_URL (prod) and a LIVE STRIPE_SECRET_KEY. The shared .env
 * holds a test key by design (see memory: no live secrets in shared .env), so
 * pass the live key just for this run:
 *   STRIPE_SECRET_KEY=sk_live_... node scripts/audit-subscription-access-2026-11-03.mjs
 */
import mysql from "mysql2/promise";
import Stripe from "stripe";
import dotenv from "dotenv";
dotenv.config();

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_live_") && !key.startsWith("rk_live_")) {
  console.error("Refusing to run: STRIPE_SECRET_KEY is not a live key, so the");
  console.error("Stripe half of this comparison would be meaningless.");
  process.exit(1);
}
const stripe = new Stripe(key);

// ── 1. Every Stripe customer with a subscription that still confers access ──
// active + trialing = paying. past_due = deliberately still granted while
// Stripe retries (server/_core/index.ts). Tracked separately so the report
// can show it.
const entitled = new Map(); // customerId -> status
for (const status of ["active", "trialing", "past_due"]) {
  for await (const sub of stripe.subscriptions.list({ status, limit: 100 })) {
    entitled.set(sub.customer, status);
  }
}
console.log(`Stripe: ${entitled.size} customers with an access-conferring subscription`);

// ── 2. Every DB row that currently grants paid access ──────────────────────
const c = await mysql.createConnection(process.env.DATABASE_URL);
const [rows] = await c.query(`
  SELECT id, email, planTier, artswrkPro, artswrkBasic, clientPremium,
         enterprisePlan, stripeCustomerId, clientStripeCustomerId,
         enterpriseStripeCustomerId
  FROM users
  WHERE planTier IN ('artist_basic','artist_pro','client_premium','enterprise_subscription')
     OR artswrkPro=1 OR artswrkBasic=1 OR clientPremium=1
     OR enterprisePlan='subscriber'`);
console.log(`DB: ${rows.length} rows currently granting paid access\n`);

// ── 3. Drift ───────────────────────────────────────────────────────────────
const drift = [];
for (const r of rows) {
  const ids = [r.stripeCustomerId, r.clientStripeCustomerId, r.enterpriseStripeCustomerId].filter(Boolean);
  const hit = ids.find(id => entitled.has(id));
  if (!hit) {
    drift.push({
      id: r.id, email: r.email, planTier: r.planTier,
      pro: r.artswrkPro, basic: r.artswrkBasic, prem: r.clientPremium,
      entPlan: r.enterprisePlan,
      stripeCustomers: ids.join(",") || "(none on file)",
    });
  }
}

console.log(`=== ACCESS WITHOUT A LIVE SUBSCRIPTION: ${drift.length} ===`);
if (drift.length) console.table(drift);
console.log("\nNote: rows with no customer id on file may be admin/comped grants,");
console.log("not webhook failures — check addedByAdmin before revoking anything.");

// ── 4. planTier vs legacy booleans (gates read both) ───────────────────────
const [mismatch] = await c.query(`
  SELECT 'pro bool set, tier not pro' k, COUNT(*) n FROM users WHERE artswrkPro=1 AND planTier <> 'artist_pro'
  UNION ALL SELECT 'tier pro, bool unset', COUNT(*) FROM users WHERE planTier='artist_pro' AND COALESCE(artswrkPro,0)=0
  UNION ALL SELECT 'basic bool set, tier not basic', COUNT(*) FROM users WHERE artswrkBasic=1 AND planTier <> 'artist_basic'
  UNION ALL SELECT 'tier basic, bool unset', COUNT(*) FROM users WHERE planTier='artist_basic' AND COALESCE(artswrkBasic,0)=0
  UNION ALL SELECT 'premium bool set, tier not premium', COUNT(*) FROM users WHERE clientPremium=1 AND planTier <> 'client_premium'
  UNION ALL SELECT 'tier premium, bool unset', COUNT(*) FROM users WHERE planTier='client_premium' AND COALESCE(clientPremium,0)=0`);
console.log("\n=== planTier vs legacy flag disagreement ===");
console.table(mismatch);

await c.end();
