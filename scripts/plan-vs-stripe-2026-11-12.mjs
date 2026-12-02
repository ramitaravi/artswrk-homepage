/**
 * Side-by-side verification list: what Artswrk thinks each user's plan is,
 * next to what Stripe is actually billing them.
 *
 * Covers the UNION of:
 *   - every paying Stripe subscriber in Ramita's 2026-11-12 export
 *   - every Artswrk account currently on a paid tier
 * so neither direction can hide.
 *
 * Read-only. Writes a CSV, changes nothing.
 */
import "dotenv/config";
import fs from "node:fs";
import mysql from "mysql2/promise";

const EXPORT = "/Users/ramitaravi/Downloads/artswrk_subscribers_2026-11-12.csv";
const OUT = "/private/tmp/claude-501/-Users-ramitaravi-artswrk-homepage/018a1beb-78e7-4bd3-9a7c-87b9363c2c5b/scratchpad/plan-vs-stripe-2026-11-12.csv";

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

/** Stripe product name -> the Artswrk tier it should grant. */
const PLAN_TO_TIER = {
  "Artswrk PRO": "artist_pro",
  "Artswrk Membership": "artist_basic",
  "Artswrk Premium": "client_premium",
  "Artswrk Enterprise Subscription": "enterprise_subscription",
};
/** Higher wins when someone holds two subscriptions. */
const RANK = { artist_pro: 3, artist_basic: 2, client_premium: 2, enterprise_subscription: 2 };
const PAID_TIERS = ["artist_pro", "artist_basic", "client_premium", "enterprise_subscription"];
/** A subscription in any of these states is one Stripe still considers live. */
const LIVE = new Set(["active", "trialing", "past_due"]);

const subs = parseCsv(EXPORT);
const byEmail = new Map();
for (const s of subs) {
  const e = s.Email.toLowerCase();
  (byEmail.get(e) ?? byEmail.set(e, []).get(e)).push(s);
}

const db = await mysql.createConnection({ uri: process.env.DATABASE_URL, connectTimeout: 20000 });
const emailList = [...byEmail.keys()].map(e => db.escape(e)).join(",");
const [rows] = await db.query(`SELECT id, email, name, userRole, planTier, deactivatedAt,
     stripeCustomerId, clientStripeCustomerId, enterpriseStripeCustomerId
   FROM users
   WHERE LOWER(email) IN (${emailList})
      OR (planTier IN (${PAID_TIERS.map(t => db.escape(t)).join(",")}) AND deactivatedAt IS NULL)`);
// which emails have more than one account
const [dupeRows] = await db.query(`SELECT LOWER(email) e, COUNT(*) n FROM users
   WHERE email IS NOT NULL AND email <> '' AND deactivatedAt IS NULL
   GROUP BY LOWER(email) HAVING COUNT(*) > 1`);
await db.end();
const dupeEmails = new Set(dupeRows.map(r => r.e));

const dbByEmail = new Map();
for (const r of rows) {
  const e = String(r.email ?? "").toLowerCase();
  (dbByEmail.get(e) ?? dbByEmail.set(e, []).get(e)).push(r);
}

const esc = v => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const out = [[
  "VERDICT", "email", "name", "userId", "role",
  "artswrk_plan", "stripe_plan", "stripe_price", "stripe_interval", "stripe_status", "stripe_started",
  "stripe_should_grant", "stripe_subscription_id", "stripe_customer_id",
  "customer_id_linked", "notes",
].join(",")];

const allEmails = new Set([...byEmail.keys(), ...rows.filter(r => !r.deactivatedAt && PAID_TIERS.includes(r.planTier)).map(r => String(r.email ?? "").toLowerCase())]);
let counts = {};

for (const email of [...allEmails].sort()) {
  const accounts = (dbByEmail.get(email) ?? []).filter(a => !a.deactivatedAt);
  const stripeRows = (byEmail.get(email) ?? []);
  const liveRows = stripeRows.filter(s => LIVE.has(s.Status));
  const notes = [];
  if (dupeEmails.has(email)) notes.push(`${accounts.length} Artswrk accounts share this email`);
  if (liveRows.filter(s => PLAN_TO_TIER[s.Plan]).length > 1) notes.push("PAYING FOR MORE THAN ONE PLAN");
  const nonMembership = liveRows.filter(s => !PLAN_TO_TIER[s.Plan]);
  if (nonMembership.length) notes.push(`also has non-membership sub: ${nonMembership.map(s => s.Plan).join("; ")}`);

  const acct = accounts[0];
  // best membership subscription Stripe says is live
  const best = liveRows.filter(s => PLAN_TO_TIER[s.Plan])
    .sort((a, b) => (RANK[PLAN_TO_TIER[b.Plan]] ?? 0) - (RANK[PLAN_TO_TIER[a.Plan]] ?? 0))[0];
  const shouldGrant = best ? PLAN_TO_TIER[best.Plan] : null;

  let verdict;
  if (!acct) verdict = "NO ARTSWRK ACCOUNT";
  else if (!best && PAID_TIERS.includes(acct.planTier)) verdict = "HAS PLAN, NOT PAYING";
  else if (!best) verdict = "MATCH (free, not paying)";
  else if (acct.planTier === shouldGrant) verdict = "MATCH";
  else verdict = "MISMATCH";
  counts[verdict] = (counts[verdict] ?? 0) + 1;

  const stored = acct ? [acct.stripeCustomerId, acct.clientStripeCustomerId, acct.enterpriseStripeCustomerId].filter(Boolean) : [];
  const linked = best ? (stored.includes(best["Customer ID"]) ? "yes" : "NO — webhook cannot revoke") : "";

  out.push([
    verdict, email, acct?.name ?? (best?.["Customer Name"] ?? ""), acct?.id ?? "", acct?.userRole ?? "",
    acct?.planTier ?? "(no account)",
    best?.Plan ?? (liveRows.length ? "(non-membership only)" : "(nothing live in Stripe)"),
    best?.Price ?? "", best?.Interval ?? "", best?.Status ?? "", best?.Started ?? "",
    shouldGrant ?? "", best?.["Subscription ID"] ?? "", best?.["Customer ID"] ?? "",
    linked, notes.join(" | "),
  ].map(esc).join(","));
}

fs.writeFileSync(OUT, out.join("\n") + "\n");
console.log("rows:", out.length - 1, "->", OUT, "\n");
console.log("=== VERDICT SUMMARY ===");
for (const [k, v] of Object.entries(counts).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(28)} ${v}`);
