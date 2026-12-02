/**
 * THE DAILY DIGEST
 * ─────────────────────────────────────────────────────────────────────────────
 * Implements §3 of docs/job-alerts-spec.md. Runs at 1:00 PM ET, content-gated:
 * an artist hears from us only on a day they have a real match.
 *
 * The loop is inverted on purpose. Matching is naturally per-job ("who wants
 * this?"), but an email is per-artist ("what does she get?"), so jobs are
 * matched first and the results pivoted into one bucket per artist. Sending
 * per-job instead would mean ten separate emails on a busy day.
 *
 * 2026-11-30: a PRO job now reaches every artist who has not opted out, and
 * triggers an email on its own. It used to be content only — it rode along in
 * a digest that a targeted regular-job match had already earned, so an artist
 * with a quiet day heard nothing. The practical effect of the change is that a
 * day with a pending PRO job mails the WHOLE eligible artist list rather than
 * the few hundred with a regular match, which is the intended reach but also
 * the reason app_settings.job_alerts_enabled matters more than it used to.
 */
import { getDb } from "../db";
import { sendHtmlEmail, ASM_GROUP_JOB_ALERTS } from "../email";
import { findMatchingArtists, type JobForMatching, type MatchedArtist } from "./matching";
import { renderDigest, renderProDigest, type DigestData } from "./templates";
import { toJobCard, toProCard } from "./format";
import { decideSend, describeMode, loadSendPolicy, loadProAudience, type ProAudience } from "./safety";
import { unsubscribeUrl } from "./unsubscribe";
import { digestModeFor, DIGEST_SCHEDULE_KEY, shouldRenderProDigest, type DigestMode } from "./digestSchedule";
import { easternDateString } from "../reminderWindow";
import { isStillHiring } from "./stillHiring";

const MAX_JOB_CARDS = 10;
const MAX_PRO_ITEMS = 5;
/** A PRO-only email has the room to show every PRO job. */
const MAX_PRO_ITEMS_PRO_ONLY = 10;

export interface DigestResult {
  mode: string;
  /** combined, pro or jobs — from app_settings.job_alerts_schedule for today's Eastern date. */
  digestMode: DigestMode;
  /** How far PRO jobs were allowed to reach — app_settings.pro_alerts_audience. */
  proAudience: ProAudience;
  /** True when nothing was sent, logged or marked. */
  dryRun: boolean;
  /** Dry runs only: one rendered email per kind of recipient, for review. */
  samples?: Array<{ isPro: boolean; subject: string; html: string }>;
  pendingJobs: number;
  pendingProJobs: number;
  recipients: number;
  sent: number;
  skipped: number;
  /** Per-artist breakdown — the whole point of a dry run. */
  plan: Array<{
    userId: number;
    email: string;
    firstName: string;
    isPro: boolean;
    /** Regular jobs that passed the service-type and distance tests. */
    jobs: number;
    /** PRO jobs. Every eligible artist gets every one of them. */
    pro: number;
    subject: string;
    willSend: boolean;
    reason?: string;
  }>;
}

type Bucket = {
  artist: MatchedArtist;
  /** Regular jobs, service-type and distance matched. */
  targetedJobs: any[];
  /** PRO jobs. No longer split by match mode — every one is broad reach. */
  proJobs: any[];
};

/** The live site. The old default was app.artswrk.com, the pre-cutover host —
 *  and with VITE_APP_URL unset in production, which it is, every job in every
 *  alert email linked artists to the old site: PRO jobs to the old PRO page,
 *  everything else to a broken jobs page. */
const appUrl = () => process.env.VITE_APP_URL || process.env.APP_URL || "https://artswrk.com";

/**
 * True when it is currently the 1 PM hour in New York. The platform cron is
 * UTC, and 1 PM ET is 17:00 UTC in summer but 18:00 in winter — so the job is
 * scheduled hourly and returns immediately except in the right local hour.
 * Self-correcting across DST, and a missed run is picked up the next hour
 * instead of skipping a day.
 */
export function isDigestHour(now = new Date()): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour: "numeric", hour12: false,
    }).format(now)
  );
  return hour === 13;
}

export interface RunOptions {
  /**
   * Treat these job ids as if they were pending, whatever their real
   * networkStatus, and DO NOT advance any job's status afterwards. This is how
   * you test against a real job without disturbing the queue — every existing
   * job is quarantined as 'suppressed', so without it a dry run has nothing to
   * chew on and tells you nothing.
   */
  simulateJobIds?: number[];
  simulateProJobIds?: number[];
  /** Override the scheduled mode (for dry runs). */
  mode?: DigestMode;
  /** Build every email but send, log and mark nothing. */
  dryRun?: boolean;
}

export async function runDigest(opts: RunOptions = {}): Promise<DigestResult> {
  const simulating = !!(opts.simulateJobIds?.length || opts.simulateProJobIds?.length);
  const dryRun = opts.dryRun === true;
  const policy = await loadSendPolicy();
  const db = await getDb();
  const empty: DigestResult = {
    mode: describeMode(policy), digestMode: opts.mode ?? "combined", proAudience: "proven", dryRun,
    pendingJobs: 0, pendingProJobs: 0, recipients: 0, sent: 0, skipped: 0, plan: [],
  };
  if (!db) return empty;

  // Loaded once and handed to every match, so one settings read covers the run.
  const proAudience = await loadProAudience();

  // One-off schedule: a PRO-only day leaves regular jobs queued, and vice versa.
  const scheduleRows: any = await db.execute(
    `SELECT settingValue FROM app_settings WHERE settingKey = '${DIGEST_SCHEDULE_KEY}' LIMIT 1`);
  const digestMode: DigestMode = opts.mode
    ?? digestModeFor(unwrap(scheduleRows)[0]?.settingValue, easternDateString(new Date()));

  // Pending regular jobs that are still hiring — a weekly job stays in after its
  // first class (see stillHiring.ts); a one-off whose date passed does not.
  const jobRows: any = digestMode === "pro" ? [] : await db.execute(`
    SELECT j.id, j.title, j.slug, j.description, j.startDate, j.endDate, j.dateType,
           j.locationAddress, j.locationCity, j.locationState, j.locationLat, j.locationLng,
           j.isHourly, j.openRate, j.clientHourlyRate, j.clientFlatRate, j.hours,
           j.masterServiceTypeId, j.clientUserId, m.name AS svc,
           COALESCE(cc.name, u.clientCompanyName,
             NULLIF(TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))),'')) AS client
    FROM jobs j
    LEFT JOIN users u ON j.clientUserId = u.id
    LEFT JOIN client_companies cc ON j.clientCompanyId = cc.id
    LEFT JOIN master_service_types m ON m.bubbleId = j.masterServiceTypeId
    WHERE ${opts.simulateJobIds?.length
             ? `j.id IN (${opts.simulateJobIds.map(Number).join(",")})`
             : `j.networkStatus = 'pending' AND j.requestStatus = 'Active'`}`);
  // Only jobs in this list are marked sent below, so a job left out here stays
  // pending — nothing is lost, and nothing sent here is ever sent twice.
  const jobs: any[] = opts.simulateJobIds?.length
    ? unwrap(jobRows)
    : unwrap(jobRows).filter((j: any) => isStillHiring(j));

  const proRows: any = digestMode === "jobs" ? [] : await db.execute(`
    SELECT p.id, p.serviceType, p.slug, p.company, p.description, p.location,
           p.locationLat, p.locationLng, p.budget, p.workFromAnywhere,
           p.masterServiceTypeId, p.createdByUserId
    FROM premium_jobs p
    WHERE ${opts.simulateProJobIds?.length
             ? `p.id IN (${opts.simulateProJobIds.map(Number).join(",")})`
             : `p.networkStatus = 'pending' AND p.status = 'Active'`}`);
  const proJobs: any[] = unwrap(proRows);

  const buckets = new Map<number, Bucket>();
  const put = (a: MatchedArtist, key: keyof Omit<Bucket, "artist">, row: any) => {
    let b = buckets.get(a.userId);
    if (!b) { b = { artist: a, targetedJobs: [], proJobs: [] }; buckets.set(a.userId, b); }
    b[key].push(row);
  };

  for (const j of jobs) {
    const { artists } = await findMatchingArtists(toMatchable(j, false));
    for (const a of artists) put(a, "targetedJobs", j);
  }
  for (const p of proJobs) {
    const { artists } = await findMatchingArtists(toMatchable(p, true), { proAudience });
    for (const a of artists) put(a, "proJobs", p);
  }

  const result: DigestResult = {
    mode: describeMode(policy),
    digestMode,
    proAudience,
    dryRun,
    ...(dryRun ? { samples: [] } : {}),
    pendingJobs: jobs.length,
    pendingProJobs: proJobs.length,
    recipients: 0, sent: 0, skipped: 0, plan: [],
  };

  for (const b of buckets.values()) {
    // THE GATE. A PRO job is a trigger in its own right, so an artist with no
    // regular match still hears about one. Until 2026-11-30 this line required
    // a targeted match and dropped anyone whose day was PRO-only.
    if (b.targetedJobs.length === 0 && b.proJobs.length === 0) continue;

    result.recipients++;

    const ordered = [...b.targetedJobs].sort(compareJobs);
    const cards = ordered.slice(0, MAX_JOB_CARDS).map((r) => toJobCard(r, appUrl()));
    // A PRO-only email is now the ordinary shape of a digest rather than the
    // exception, so the PRO cap follows the template that actually renders:
    // the roomier one when there are no regular job cards to share space with.
    // shouldRenderProDigest is the one place that decides this, so the cap and
    // the template can never disagree about which email is being built.
    const proOnly = shouldRenderProDigest(digestMode, cards.length);
    const proShown = b.proJobs.slice(0, proOnly ? MAX_PRO_ITEMS_PRO_ONLY : MAX_PRO_ITEMS);
    const pro = proShown.map((r) => toProCard(r, appUrl()));

    const data: DigestData = {
      firstName: b.artist.firstName,
      jobs: cards,
      totalMatchCount: ordered.length,
      proJobs: pro,
      isProMember: b.artist.isPro,
      jobsUrl: `${appUrl()}/jobs`,
      preferencesUrl: `${appUrl()}/app/settings?section=notifications`,
      unsubscribeUrl: unsubscribeUrl(appUrl(), b.artist.userId),
    };
    // An artist whose only matches today are PRO jobs gets the PRO email, never a
    // regular digest that reads "0 new jobs near you" (that went out on 2026-09-15).
    const { subject, html } = proOnly ? renderProDigest(data) : renderDigest(data);

    const decision = decideSend(policy, b.artist.email);
    result.plan.push({
      userId: b.artist.userId, email: b.artist.email, firstName: b.artist.firstName,
      isPro: b.artist.isPro, jobs: b.targetedJobs.length, pro: b.proJobs.length,
      subject, willSend: decision.send,
      ...(decision.send ? {} : { reason: decision.reason }),
    });

    if (dryRun) {
      if (result.samples!.length < 2 && !result.samples!.some((s) => s.isPro === b.artist.isPro)) {
        result.samples!.push({ isPro: b.artist.isPro, subject, html });
      }
      continue;
    }
    if (!decision.send) { result.skipped++; continue; }

    const { ok, messageId } = await sendHtmlEmail({
      to: b.artist.email,
      subject,
      html,
      asmGroupId: ASM_GROUP_JOB_ALERTS,
      unsubscribeUrl: data.unsubscribeUrl,
    });

    // Log every job the artist actually saw. Anything shown but unlogged comes
    // back in the next digest, and anything logged but NOT shown is lost to
    // that artist for good — so this list has to be exactly what was rendered.
    for (const j of ordered.slice(0, MAX_JOB_CARDS)) {
      await logSend(db, { jobId: j.id, userId: b.artist.userId, ok, messageId });
    }
    for (const p of proShown) {
      await logSend(db, { premiumJobId: p.id, userId: b.artist.userId, ok, messageId });
    }
    if (ok) result.sent++; else result.skipped++;
  }

  // Mark the batch done regardless of recipient count. A job that matched
  // nobody must not sit pending and be retried forever — §2 of the spec.
  // Never advance status while simulating: a test must leave the queue exactly
  // as it found it.
  // Only the kind of job that went out is marked: on a PRO-only day the regular
  // jobs were never loaded, so they stay pending for the next run.
  //
  // A PRO job is retired even though the warm-list cap means it never reached
  // the cold cohort. That is intentional: it is a queue, not a delivery
  // guarantee, and leaving jobs pending so they could be re-sent later would
  // mean re-sending to everyone already mailed too. If the cold artists are
  // ever brought in, they get the PRO jobs live at that time, not a backlog.
  if (!simulating && !dryRun && policy.enabled) {
    if (jobs.length) {
      await db.execute(`UPDATE jobs SET networkStatus='sent_digest', networkSentAt=NOW()
                        WHERE id IN (${jobs.map((j) => j.id).join(",")})`);
    }
    if (proJobs.length) {
      await db.execute(`UPDATE premium_jobs SET networkStatus='sent_digest', networkSentAt=NOW()
                        WHERE id IN (${proJobs.map((p) => p.id).join(",")})`);
    }
  }

  return result;
}

/** Soonest start first, then highest rate — the §5 ordering. */
function compareJobs(a: any, b: any): number {
  const at = a.startDate ? new Date(a.startDate).getTime() : Infinity;
  const bt = b.startDate ? new Date(b.startDate).getTime() : Infinity;
  if (at !== bt) return at - bt;
  return (b.clientHourlyRate ?? b.clientFlatRate ?? 0) - (a.clientHourlyRate ?? a.clientFlatRate ?? 0);
}

function toMatchable(row: any, isPremium: boolean): JobForMatching {
  const lat = row.locationLat != null ? Number(row.locationLat) : null;
  const lng = row.locationLng != null ? Number(row.locationLng) : null;
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
  return {
    id: row.id,
    isPremium,
    masterServiceTypeId: row.masterServiceTypeId ?? null,
    lat: hasCoords ? lat : null,
    lng: hasCoords ? lng : null,
    isRemote: !hasCoords || row.workFromAnywhere === 1 || row.workFromAnywhere === true,
    ownerUserId: isPremium ? row.createdByUserId ?? null : row.clientUserId ?? null,
  };
}

async function logSend(
  db: any,
  { jobId, premiumJobId, userId, ok, messageId }:
    { jobId?: number; premiumJobId?: number; userId: number; ok: boolean; messageId?: string }
) {
  const mid = messageId ? `'${String(messageId).replace(/'/g, "''")}'` : "NULL";
  await db.execute(`
    INSERT IGNORE INTO email_send_log (jobId, premiumJobId, userId, sendType, status, providerMessageId, recipientCount, sentAt)
    VALUES (${jobId ?? "NULL"}, ${premiumJobId ?? "NULL"}, ${userId}, 'digest', '${ok ? "sent" : "failed"}', ${mid}, 1, NOW())`);
}

function unwrap(rows: any): any[] {
  return Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
}
