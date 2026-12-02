/**
 * Two fixes, recomputed live every run:
 *
 *   PART A — grant people the tier they are already paying Stripe for.
 *   PART B — store the Stripe customer id they are actually billed under, so
 *            `revokeByCustomerId` can find them when they do cancel. Without
 *            this these accounts can never be revoked by the webhook.
 *
 * Matching rule (learned the hard way on 2026-11-12): an account matches a
 * Stripe subscription by **customer id OR email** — neither key alone is
 * enough. Customer-id-only misses people who re-subscribed under a fresh
 * Stripe customer; email-only invents problems for people whose Stripe email
 * differs from their Artswrk email (e.g. Emerson Herr).
 *
 * `active`, `trialing` and `past_due` all count as paying — past_due means
 * dunning is still running, not that they have cancelled.
 *
 * Source of truth for Stripe is Ramita's subscriber export. Nothing is read
 * from a temp file, so the script cannot act on a stale snapshot.
 *
 * DRY RUN BY DEFAULT. Pass --apply to write.
 */
import "dotenv/config";
import fs from "node:fs";
import mysql from "mysql2/promise";

const APPLY = process.argv.includes("--apply");
const EXPORT = process.env.SUBSCRIBER_CSV
  ?? "/Users/ramitaravi/Downloads/artswrk_subscribers_2026-11-12.csv";

const PLAN_TO_TIER = {
  "Artswrk PRO": "artist_pro",
  "Artswrk Membership": "artist_basic",
  "Artswrk Premium": "client_premium",
  "Artswrk Enterprise Subscription": "enterprise_subscription",
};
const RANK = { artist_pro: 3, artist_basic: 2, client_premium: 2, enterprise_subscription: 2 };
const LIVE = new Set(["active", "trialing", "past_due"]);
const FLAGS = {
  artist_basic: { artswrkPro: 0, artswrkBasic: 1 },
  artist_pro: { artswrkPro: 1, artswrkBasic: 0 },
  client_premium: { clientPremium: 1 },
  enterprise_subscription: {},
};
const CUST_COLUMN = {
  artist_free: "stripeCustomerId", artist_basic: "stripeCustomerId", artist_pro: "stripeCustomerId",
  client_on_demand: "clientStripeCustomerId", client_premium: "clientStripeCustomerId",
  enterprise_on_demand: "enterpriseStripeCustomerId", enterprise_subscription: "enterpriseStripeCustomerId",
};

/** Needs a human decision, not a tier change. */
const HELD = new Map([
  [1020783, "Client account paying for an ARTIST Membership ($1.99/mo) — making a Client artist_basic would be wrong"],
]);

function parseCsv(path) {
  const lines = fs.readFileSync(path, "utf8").replace(/^﻿/, "").split("\n").filter(Boolean);
  const head = lines[0].split(",").map(h => h.trim());
  return lines.slice(1).map((l) => {
    const cells = []; let cur = "", q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if (ch === "," && !q) { cells.push(cur); cur = ""; }
      else cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(head.map((h, i) => [h, (cells[i] ?? "").trim()]));
  });
}

const paying = parseCsv(EXPORT).filter(s => LIVE.has(s.Status) && PLAN_TO_TIER[s.Plan]);

const db = await mysql.createConnection({ uri: process.env.DATABASE_URL, connectTimeout: 20000 });
const [users] = await db.query(`SELECT id, email, name, userRole, planTier,
     stripeCustomerId, clientStripeCustomerId, enterpriseStripeCustomerId
   FROM users WHERE deactivatedAt IS NULL`);

// Index by both keys, because neither alone is sufficient.
const byEmail = new Map(), byCust = new Map();
for (const u of users) {
  if (u.email) byEmail.set(String(u.email).toLowerCase(), u);
  for (const k of ["stripeCustomerId", "clientStripeCustomerId", "enterpriseStripeCustomerId"]) {
    if (u[k]) byCust.set(u[k], u);
  }
}

/** userId -> best live subscription Stripe says they hold */
const best = new Map();
const unmatched = [];
for (const s of paying) {
  const u = byCust.get(s["Customer ID"]) ?? byEmail.get(s.Email.toLowerCase());
  if (!u) { unmatched.push(s); continue; }
  const tier = PLAN_TO_TIER[s.Plan];
  const prev = best.get(u.id);
  if (!prev || (RANK[tier] ?? 0) > (RANK[prev.tier] ?? 0)) {
    best.set(u.id, { tier, sub: s, user: u });
  }
}

const upgrades = [], links = [], held = [];
for (const [userId, b] of best) {
  if (HELD.has(userId)) { held.push({ userId, email: b.user.email, why: HELD.get(userId) }); continue; }
  if (b.user.planTier !== b.tier) {
    upgrades.push({ userId, email: b.user.email, from: b.user.planTier, to: b.tier,
      plan: b.sub.Plan, price: `${b.sub.Price}/${b.sub.Interval}`, status: b.sub.Status, started: b.sub.Started });
  }
  const tierAfter = b.user.planTier === b.tier ? b.user.planTier : b.tier;
  const col = CUST_COLUMN[tierAfter];
  const stored = [b.user.stripeCustomerId, b.user.clientStripeCustomerId, b.user.enterpriseStripeCustomerId].filter(Boolean);
  if (col && b.user[col] !== b.sub["Customer ID"]) {
    links.push({ userId, email: b.user.email, col, to: b.sub["Customer ID"],
      had: b.user[col] ?? "(null)", alsoStored: stored.join(",") || "(none)" });
  }
}

console.log(`${APPLY ? "APPLY" : "DRY RUN"} — recomputed live against ${EXPORT.split("/").pop()}\n`);
console.log(`paying membership subscriptions in export: ${paying.length}`);
console.log(`matched to an active Artswrk account:      ${best.size}`);
console.log(`no account matched by customer id OR email: ${unmatched.length}`);

console.log(`\n── PART A: grant the tier they already pay for (${upgrades.length}) ──`);
for (const u of upgrades) {
  console.log(`  ${String(u.userId).padEnd(10)} ${String(u.email).padEnd(36)} ${u.from.padEnd(18)} -> ${u.to.padEnd(16)} ${u.plan} ${u.price} (${u.status}, since ${u.started})`);
}
console.log(`\n── PART B: link the real Stripe customer id (${links.length}) ──`);
for (const l of links) {
  console.log(`  ${String(l.userId).padEnd(10)} ${String(l.email).padEnd(40)} ${l.col} = ${l.to}   (had ${l.had})`);
}
if (held.length) {
  console.log(`\n── held for Ramita (${held.length}) ──`);
  for (const h of held) console.log(`  ${h.userId}  ${h.email}\n      ${h.why}`);
}
if (unmatched.length) {
  console.log(`\n── paying, but no Artswrk account found (${unmatched.length}) ──`);
  for (const s of unmatched) console.log(`  ${s.Email.padEnd(36)} ${s.Plan} ${s.Price}/${s.Interval} since ${s.Started}  ${s["Customer ID"]}`);
}

if (!APPLY) {
  console.log("\nNothing written. Re-run with --apply.");
  await db.end();
  process.exit(0);
}

for (const u of upgrades) {
  const sets = [`planTier = ${db.escape(u.to)}`];
  for (const [col, val] of Object.entries(FLAGS[u.to] ?? {})) sets.push(`${col} = ${val}`);
  await db.execute(`UPDATE users SET ${sets.join(", ")} WHERE id = ${u.userId}`);
}
for (const l of links) {
  await db.execute(`UPDATE users SET ${l.col} = ${db.escape(l.to)} WHERE id = ${l.userId}`);
}
console.log(`\nAPPLIED: ${upgrades.length} tier grant(s), ${links.length} customer-id link(s).`);
const ids = [...new Set([...upgrades.map(u => u.userId), ...links.map(l => l.userId)])];
if (ids.length) {
  const [after] = await db.query(`SELECT id, email, planTier, stripeCustomerId, clientStripeCustomerId, enterpriseStripeCustomerId
     FROM users WHERE id IN (${ids.join(",")})`);
  console.table(after);
}
await db.end();
