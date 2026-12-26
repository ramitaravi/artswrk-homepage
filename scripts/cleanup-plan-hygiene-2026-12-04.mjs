#!/usr/bin/env node
/**
 * PLAN HYGIENE CLEANUP  (follow-up to the 3 Dec 2026 incident repair)
 * ─────────────────────────────────────────────────────────────────────────────
 * Three small fixes Ramita approved on 4 Dec 2026:
 *
 *   A. null_tier_to_free      Artist rows with planTier NULL, no PRO/Basic flag
 *                             and no live Stripe sub  -> planTier 'artist_free'
 *   B. fill_pro_sub_id        PRO artists with no stored stripeSubscriptionId
 *                             -> fill subscription + price ID from their live
 *                             Stripe PRO sub, so Settings can show renewal date
 *   C. deactivated_basic_off  Deactivated artists still flagged Basic, with no
 *                             live Stripe sub  -> artswrkBasic 0, 'artist_free'
 *
 * Anything that does not fit its rule cleanly is HELD and listed, never written:
 * a NULL-tier row that carries a PRO/Basic flag or a live sub, a PRO row with no
 * unique matching live PRO sub, a deactivated Basic row with a live sub.
 *
 * Safety (same conventions as restore-paid-plans-from-stripe.mjs):
 *   - DRY RUN by default; --apply to write.
 *   - Stripe matching by email first, then stripeCustomerId; an email or
 *     customer ID shared by more than one Artist account is held.
 *   - Live Stripe data only: a live key, or STRIPE_ENTITLEMENTS_FILE (JSON array
 *     of { plan, subscriptionId, priceId, status, customerId, email } covering
 *     EVERY price on the Artist PRO and Basic products).
 *   - On --apply, backs up the touched rows' plan columns to
 *     users_plan_backup_hygiene_<timestamp> first and prints a one-line undo.
 *   - Writes a CSV (contains emails; gitignored).
 *
 * Usage:
 *   node scripts/cleanup-plan-hygiene-2026-12-04.mjs            # dry run
 *   node scripts/cleanup-plan-hygiene-2026-12-04.mjs --apply    # write
 */
import Stripe from "stripe";
import mysql from "mysql2/promise";
import fs from "fs";

const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const PRO_PRODUCT = process.env.RESTORE_ARTIST_PRO_PRODUCT_ID || "prod_OvKXdVHLUpHLCn";
const BASIC_PRODUCT = process.env.RESTORE_ARTIST_BASIC_PRODUCT_ID || "prod_Qcyd0J11o6fNHz";
const ENTITLED = new Set(["active", "trialing", "past_due"]);
const ENTITLEMENTS_FILE = process.env.STRIPE_ENTITLEMENTS_FILE || null;

if (!process.env.DATABASE_URL) { console.error("Missing DATABASE_URL."); process.exit(1); }
if (!ENTITLEMENTS_FILE) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key || !/^(sk|rk)_live_/.test(key)) {
    console.error("Needs a live STRIPE_SECRET_KEY (sk_live_/rk_live_) or STRIPE_ENTITLEMENTS_FILE.");
    process.exit(1);
  }
}

const norm = (e) => (e ? String(e).trim().toLowerCase() : null);
const rank = { basic: 1, pro: 2 };

// ── 1. Live Stripe entitlements ──────────────────────────────────────────────
const byEmail = new Map();
const byCustomer = new Map();
const record = (ent) => {
  for (const [map, k] of [[byEmail, ent.email], [byCustomer, ent.customerId]]) {
    if (!k) continue;
    const prev = map.get(k);
    if (!prev || rank[ent.plan] > rank[prev.plan]) map.set(k, ent);
  }
};
let entCount = 0;
if (ENTITLEMENTS_FILE) {
  for (const e of JSON.parse(fs.readFileSync(ENTITLEMENTS_FILE, "utf8"))) {
    if (!ENTITLED.has(e.status) || (e.plan !== "pro" && e.plan !== "basic")) continue;
    record({ ...e, email: norm(e.email) }); entCount++;
  }
} else {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100, expand: ["data.customer"] })) {
    if (!ENTITLED.has(sub.status)) continue;
    const customerId = typeof sub.customer === "string" ? sub.customer : sub.customer.id;
    const email = typeof sub.customer === "object" && !sub.customer.deleted ? norm(sub.customer.email) : null;
    for (const item of sub.items.data) {
      const product = typeof item.price.product === "string" ? item.price.product : item.price.product?.id;
      const plan = product === PRO_PRODUCT ? "pro" : product === BASIC_PRODUCT ? "basic" : null;
      if (plan) { record({ plan, subscriptionId: sub.id, priceId: item.price.id, status: sub.status, customerId, email }); entCount++; }
    }
  }
}
console.log(`Live Stripe Artist entitlements loaded: ${entCount}.`);

// ── 2. Artist rows ───────────────────────────────────────────────────────────
const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL, timezone: "Z" });
const [artists] = await conn.execute(
  `SELECT id, email, stripeCustomerId, artswrkPro, artswrkBasic, planTier,
          stripeSubscriptionId, stripePriceId, artistStripeProductId, deactivatedAt
     FROM users WHERE userRole = 'Artist'`,
);
const emailCount = new Map();
const custCount = new Map();
for (const u of artists) {
  const e = norm(u.email);
  if (e) emailCount.set(e, (emailCount.get(e) ?? 0) + 1);
  if (u.stripeCustomerId) custCount.set(u.stripeCustomerId, (custCount.get(u.stripeCustomerId) ?? 0) + 1);
}
/** Unique live entitlement for this account, or { ambiguous } / null. */
function entitlementFor(u) {
  const e = norm(u.email);
  const byE = e ? byEmail.get(e) : undefined;
  const byC = u.stripeCustomerId ? byCustomer.get(u.stripeCustomerId) : undefined;
  if (byE && emailCount.get(e) > 1) return { ambiguous: `email shared by ${emailCount.get(e)} Artist accounts` };
  if (!byE && byC && custCount.get(u.stripeCustomerId) > 1) return { ambiguous: `customer ${u.stripeCustomerId} shared by ${custCount.get(u.stripeCustomerId)} Artist accounts` };
  if (byE && byC && byE.subscriptionId !== byC.subscriptionId && byE.plan !== byC.plan) return { ambiguous: `email -> ${byE.plan}, customer ID -> ${byC.plan}` };
  return byE ?? byC ?? null;
}

const changes = [];
const held = [];
for (const u of artists) {
  const base = { userId: u.id, email: u.email, before: `pro=${u.artswrkPro} basic=${u.artswrkBasic} tier=${u.planTier} sub=${u.stripeSubscriptionId ?? ""}` };
  const isPro = u.artswrkPro === 1;
  const isBasic = u.artswrkBasic === 1 || u.planTier === "artist_basic";

  // A. NULL planTier
  if (u.planTier == null && !u.deactivatedAt) {
    const ent = entitlementFor(u);
    if (isPro || u.artswrkBasic === 1) held.push({ ...base, rule: "A", reason: "planTier NULL but a PRO/Basic flag is set" });
    else if (ent?.ambiguous) held.push({ ...base, rule: "A", reason: ent.ambiguous });
    else if (ent) held.push({ ...base, rule: "A", reason: `planTier NULL but live Stripe ${ent.plan} sub ${ent.subscriptionId}` });
    else changes.push({ ...base, action: "null_tier_to_free", after: "artist_free" });
    continue;
  }

  // B. PRO with no stored subscription ID
  if (u.planTier === "artist_pro" && isPro && !u.stripeSubscriptionId && !u.deactivatedAt) {
    const ent = entitlementFor(u);
    if (!ent) held.push({ ...base, rule: "B", reason: "PRO but no live Stripe PRO sub found (comp?)" });
    else if (ent.ambiguous) held.push({ ...base, rule: "B", reason: ent.ambiguous });
    else if (ent.plan !== "pro") held.push({ ...base, rule: "B", reason: `live Stripe sub is ${ent.plan}, not PRO` });
    else changes.push({ ...base, action: "fill_pro_sub_id", after: `sub=${ent.subscriptionId} price=${ent.priceId}`, ent });
    continue;
  }

  // C. Deactivated but still Basic
  if (u.deactivatedAt && isBasic && !isPro) {
    const ent = entitlementFor(u);
    if (ent?.ambiguous) held.push({ ...base, rule: "C", reason: ent.ambiguous });
    else if (ent) held.push({ ...base, rule: "C", reason: `deactivated but live Stripe ${ent.plan} sub ${ent.subscriptionId}: cancel in Stripe?` });
    else changes.push({ ...base, action: "deactivated_basic_off", after: "basic=0 tier=artist_free" });
  }
}

// ── 3. Report ────────────────────────────────────────────────────────────────
const count = (a) => changes.filter((c) => c.action === a).length;
console.log(`\nProposed changes:`);
console.log(`  A. null_tier_to_free     ${count("null_tier_to_free")}   (expected ~23)`);
console.log(`  B. fill_pro_sub_id       ${count("fill_pro_sub_id")}   (expected ~11)`);
console.log(`  C. deactivated_basic_off ${count("deactivated_basic_off")}   (expected ~4)`);
console.log(`  held for review          ${held.length}`);
for (const h of held) console.log(`    [${h.rule}] #${h.userId} ${h.email}  ${h.before}  — ${h.reason}`);

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const csvPath = `restore-paid-plans-hygiene-${APPLY ? "applied" : "dryrun"}-${stamp}.csv`;
fs.writeFileSync(csvPath, ["action,userId,email,before,after,note",
  ...changes.map((c) => [c.action, c.userId, c.email, c.before, c.after, ""].map(q).join(",")),
  ...held.map((h) => [`held_${h.rule}`, h.userId, h.email, h.before, "", h.reason].map(q).join(",")),
].join("\n"));
console.log(`\nWrote ${csvPath}`);

// ── 4. Apply ─────────────────────────────────────────────────────────────────
if (!APPLY || changes.length === 0) {
  console.log(APPLY ? "\nNothing to apply." : "\nDRY RUN: nothing changed. Re-run with --apply to write these changes.");
} else {
  const backup = `users_plan_backup_hygiene_${stamp.replace(/-/g, "")}`;
  // TiDB has no CREATE TABLE ... AS SELECT: declare, then fill.
  await conn.execute(
    `CREATE TABLE ${backup} (
       id BIGINT PRIMARY KEY, artswrkPro TINYINT, artswrkBasic TINYINT,
       planTier VARCHAR(64), stripeSubscriptionId VARCHAR(255),
       stripePriceId VARCHAR(255), artistStripeProductId VARCHAR(255))`,
  );
  const ids = changes.map((c) => c.userId);
  const [saved] = await conn.query(
    `INSERT INTO ${backup} (id, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, artistStripeProductId)
       SELECT id, artswrkPro, artswrkBasic, planTier, stripeSubscriptionId, stripePriceId, artistStripeProductId
         FROM users WHERE id IN (?)`,
    [ids],
  );
  if (saved.affectedRows !== ids.length) {
    console.error(`Backup saved ${saved.affectedRows} of ${ids.length} rows. Aborting before any write.`);
    await conn.end(); process.exit(1);
  }
  console.log(`\nBackup table created: ${backup} (${saved.affectedRows} rows).`);

  for (const c of changes) {
    if (c.action === "null_tier_to_free") {
      await conn.execute(`UPDATE users SET planTier = 'artist_free' WHERE id = ? AND planTier IS NULL`, [c.userId]);
    } else if (c.action === "fill_pro_sub_id") {
      await conn.execute(
        `UPDATE users SET stripeSubscriptionId = ?, stripePriceId = ?, artistStripeProductId = COALESCE(artistStripeProductId, ?)
          WHERE id = ? AND planTier = 'artist_pro' AND (stripeSubscriptionId IS NULL OR stripeSubscriptionId = '')`,
        [c.ent.subscriptionId, c.ent.priceId, c.ent.subscriptionId, c.userId],
      );
    } else if (c.action === "deactivated_basic_off") {
      await conn.execute(
        `UPDATE users SET artswrkBasic = 0, planTier = 'artist_free' WHERE id = ? AND deactivatedAt IS NOT NULL AND artswrkPro = 0`,
        [c.userId],
      );
    }
  }
  console.log(`Applied ${changes.length} changes. ${held.length} held (see CSV).`);
  console.log(`To undo: UPDATE users u JOIN ${backup} b ON b.id = u.id SET u.artswrkPro=b.artswrkPro, u.artswrkBasic=b.artswrkBasic, u.planTier=b.planTier, u.stripeSubscriptionId=b.stripeSubscriptionId, u.stripePriceId=b.stripePriceId, u.artistStripeProductId=b.artistStripeProductId;`);
}
await conn.end();
