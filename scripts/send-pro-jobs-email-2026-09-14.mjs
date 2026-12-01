/**
 * One-time "New PRO jobs" email (approved by Ramita 2026-09-14), sent on its own
 * instead of inside the 1 PM digest so the PRO listings get their own spotlight.
 * PRO members see every detail; everyone else sees the job titles and an
 * upgrade button.
 *
 *   npx tsx scripts/send-pro-jobs-email-2026-09-14.mjs                     # dry run: counts + draft files, sends nothing
 *   EMAIL_REDIRECT_TO= npx tsx scripts/send-pro-jobs-email-2026-09-14.mjs --send --audience matched
 *
 * Audiences:
 *   matched  every artist matched to at least one of these PRO jobs
 *   digest   only artists getting tomorrow's regular digest (a targeted match today)
 *   targeted PRO members, plus artists whose services match a PRO job
 *
 * After sending, the PRO jobs are marked sent so tomorrow's digest has regular
 * jobs only. Safe to re-run: anyone already logged as sent for these jobs is skipped.
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { getDb } from "../server/db.ts";
import { sendHtmlEmail, ASM_GROUP_JOB_ALERTS } from "../server/email.ts";
import { findMatchingArtists } from "../server/jobAlerts/matching.ts";
import { renderProDigest } from "../server/jobAlerts/templates.ts";
import { toProCard } from "../server/jobAlerts/format.ts";
import { decideSend, describeMode, loadSendPolicy } from "../server/jobAlerts/safety.ts";
import { unsubscribeUrl } from "../server/jobAlerts/unsubscribe.ts";

const args = process.argv.slice(2);
const SEND = args.includes("--send");
const AUDIENCE = args[args.indexOf("--audience") + 1];
const OUT = args.includes("--out") ? args[args.indexOf("--out") + 1] : null;
if (SEND && !["matched", "digest", "targeted"].includes(AUDIENCE)) {
  console.error("--send needs --audience matched|digest|targeted");
  process.exit(1);
}

const APP = process.env.VITE_APP_URL || "https://artswrk.com";
const db = await getDb();
const q = async (sql) => (await db.execute(sql))[0];
const policy = await loadSendPolicy();
console.log(describeMode(policy));

const matchable = (r, isPremium) => {
  const lat = r.locationLat != null ? Number(r.locationLat) : null;
  const lng = r.locationLng != null ? Number(r.locationLng) : null;
  const has = Number.isFinite(lat) && Number.isFinite(lng);
  return {
    id: r.id, isPremium, masterServiceTypeId: r.masterServiceTypeId ?? null,
    lat: has ? lat : null, lng: has ? lng : null,
    isRemote: !has || r.workFromAnywhere === 1 || r.workFromAnywhere === true,
    ownerUserId: isPremium ? r.createdByUserId ?? null : r.clientUserId ?? null,
  };
};

const pro = await q(`
  SELECT p.id, p.serviceType, p.slug, p.company, p.description, p.location, p.locationLat, p.locationLng,
         p.budget, p.workFromAnywhere, p.masterServiceTypeId, p.createdByUserId
  FROM premium_jobs p WHERE p.networkStatus = 'pending' AND p.status = 'Active' ORDER BY p.id DESC`);
if (!pro.length) { console.log("No PRO jobs are queued. Nothing to do."); process.exit(0); }
const proIds = pro.map((p) => p.id);
console.log(`PRO jobs: ${pro.length} (${pro.map((p) => p.company).filter((v, i, a) => a.indexOf(v) === i).join(", ")})`);

// Per artist: which PRO jobs matched, and whether any match was on their services.
const artists = new Map();
for (const p of pro) {
  const { artists: matched, mode } = await findMatchingArtists(matchable(p, true));
  for (const a of matched) {
    let e = artists.get(a.userId);
    if (!e) artists.set(a.userId, (e = { a, targeted: [], broad: [] }));
    (mode === "broad" ? e.broad : e.targeted).push(p);
  }
}

// Tomorrow's digest audience: anyone with a targeted regular-job match (or targeted PRO).
const regular = await q(`
  SELECT j.id, j.masterServiceTypeId, j.locationLat, j.locationLng, j.clientUserId FROM jobs j
  WHERE j.networkStatus = 'pending' AND j.requestStatus = 'Active' AND (j.startDate IS NULL OR j.startDate > NOW())`);
const digestIds = new Set();
for (const j of regular) for (const a of (await findMatchingArtists(matchable(j, false))).artists) digestIds.add(a.userId);

const all = [...artists.values()];
const audiences = {
  matched: all,
  digest: all.filter((e) => digestIds.has(e.a.userId) || e.targeted.length),
  targeted: all.filter((e) => e.a.isPro || e.targeted.length),
};
for (const [k, list] of Object.entries(audiences)) {
  console.log(`audience ${k.padEnd(8)} ${String(list.length).padStart(5)} artists (${list.filter((e) => e.a.isPro).length} PRO members)`);
}

const render = (e) => {
  // Jobs that matched their services first, then everything else.
  const jobs = [...e.targeted, ...e.broad.filter((p) => !e.targeted.includes(p))];
  return renderProDigest({
    firstName: e.a.firstName || "there",
    jobs: [], totalMatchCount: 0,
    proJobs: jobs.map((r) => toProCard(r, APP)),
    isProMember: e.a.isPro,
    jobsUrl: `${APP}/jobs`,
    preferencesUrl: `${APP}/app/settings?section=notifications`,
    unsubscribeUrl: unsubscribeUrl(APP, e.a.userId),
  });
};

if (!SEND) {
  if (OUT) {
    const member = all.find((e) => e.a.isPro && e.targeted.length) ?? all.find((e) => e.a.isPro);
    const nonMember = all.find((e) => !e.a.isPro && e.targeted.length) ?? all.find((e) => !e.a.isPro);
    const drafts = {};
    for (const [key, e] of [["member", member], ["nonMember", nonMember]]) {
      if (!e) continue;
      const { subject, html } = render({ ...e, a: { ...e.a, firstName: "Alex" } });
      writeFileSync(`${OUT}/pro-email-${key}.html`, html);
      drafts[key] = { subject, jobs: e.targeted.length + e.broad.length };
    }
    writeFileSync(`${OUT}/pro-email-stats.json`, JSON.stringify({
      drafts, jobs: pro.map((p) => ({ id: p.id, title: p.serviceType, company: p.company })),
      audiences: Object.fromEntries(Object.entries(audiences).map(([k, l]) => [k, { artists: l.length, members: l.filter((e) => e.a.isPro).length }])),
    }, null, 2));
    console.log(`Drafts written to ${OUT}`);
  }
  console.log("\nDRY RUN — nothing was sent. Add --send --audience <name> to send.");
  process.exit(0);
}

const already = new Set((await q(`
  SELECT DISTINCT userId FROM email_send_log
  WHERE sendType = 'digest' AND status = 'sent' AND premiumJobId IN (${proIds.join(",")})`)).map((r) => r.userId));

const list = audiences[AUDIENCE];
let sent = 0, skipped = 0, failed = 0;
for (const e of list) {
  if (already.has(e.a.userId)) { skipped++; continue; }
  const decision = decideSend(policy, e.a.email);
  if (!decision.send) { skipped++; continue; }
  const { subject, html } = render(e);
  const { ok, messageId } = await sendHtmlEmail({
    to: e.a.email, subject, html,
    asmGroupId: ASM_GROUP_JOB_ALERTS,
    unsubscribeUrl: unsubscribeUrl(APP, e.a.userId),
  });
  const mid = messageId ? `'${String(messageId).replace(/'/g, "''")}'` : "NULL";
  for (const p of [...e.targeted, ...e.broad]) {
    await db.execute(`
      INSERT IGNORE INTO email_send_log (jobId, premiumJobId, userId, sendType, status, providerMessageId, recipientCount, sentAt)
      VALUES (NULL, ${p.id}, ${e.a.userId}, 'digest', '${ok ? "sent" : "failed"}', ${mid}, 1, NOW())`);
  }
  if (ok) sent++; else failed++;
  if ((sent + failed) % 250 === 0) console.log(`  … ${sent} sent, ${failed} failed, ${skipped} skipped`);
}
console.log(`\nDone: ${sent} sent, ${failed} failed, ${skipped} skipped (of ${list.length}).`);

if (sent > 0) {
  await db.execute(`UPDATE premium_jobs SET networkStatus = 'sent_digest', networkSentAt = NOW() WHERE id IN (${proIds.join(",")})`);
  console.log(`Marked ${proIds.length} PRO jobs as sent — tomorrow's digest will have regular jobs only.`);
}
process.exit(0);
