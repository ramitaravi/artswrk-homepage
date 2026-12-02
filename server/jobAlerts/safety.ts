/**
 * SEND SAFETY GATES
 * ─────────────────────────────────────────────────────────────────────────────
 * Every job-alert send passes through here. The system is OFF unless somebody
 * deliberately turns it on, and there are four independent ways to keep it off,
 * so a mistake in any one of them still cannot mail a real artist.
 *
 *   1. DB switch      app_settings.job_alerts_enabled — the admin UI toggle.
 *                     Absent or anything other than "true" = off. This is the
 *                     master switch, in the database rather than an env var so
 *                     it can be turned OFF INSTANTLY mid-send without a deploy.
 *   2. JOB_ALERTS_KILL  set to "true" and nothing sends, whatever the DB says.
 *                     The break-glass override.
 *   3. JOB_ALERTS_ENABLED  an env-only way to enable, for CLI dry runs and
 *                     tests without touching the shared DB switch.
 *   4. JOB_ALERTS_ALLOWLIST  when set, ONLY these addresses can receive
 *                     anything. Everyone else is dropped and counted.
 *
 * Plus EMAIL_REDIRECT_TO in server/email.ts, which reroutes every message to a
 * single inbox outside production, and loadProAudience() below, which caps how
 * far a PRO job may reach even when sending is fully on.
 *
 * The policy is loaded ONCE per run and passed down, rather than each send
 * hitting the database. Loading it per recipient would be thousands of queries;
 * loading it once per run keeps a mid-run "turn it off" from taking effect
 * until the next run, which is the right trade for a run measured in seconds.
 */
import { getDb } from "../db";

export const SETTING_KEY = "job_alerts_enabled";

export interface SendPolicy {
  /** Whether any send may happen at all. */
  enabled: boolean;
  /** When non-empty, the only addresses allowed to receive. */
  allowlist: string[];
  /** Why it is on or off, for the log banner. */
  reason: string;
}

export const ALLOWLIST: string[] = (process.env.JOB_ALERTS_ALLOWLIST ?? "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/**
 * Known-safe addresses for testing. NOT automatically allowed — they only
 * receive mail if the allowlist names them. Exported so scripts can label
 * "is this a real artist?" consistently in one place.
 */
export const SAFE_TEST_ADDRESSES = ["ramita@artswrk.com", "ramitaravi.94@gmail.com"];

export function isSafeTestAddress(email: string): boolean {
  const e = email.trim().toLowerCase();
  if (SAFE_TEST_ADDRESSES.includes(e)) return true;
  return /^ramitaravi\.94\+[^@]*@gmail\.com$/.test(e) || /^ramita\+[^@]*@artswrk\.com$/.test(e);
}

/** Read the DB switch. Any failure reads as OFF — if we can't prove sending was
 *  enabled, we don't send. */
export async function isEnabledInDb(): Promise<boolean> {
  try {
    const db = await getDb();
    if (!db) return false;
    const rows: any = await db.execute(
      `SELECT settingValue FROM app_settings WHERE settingKey = '${SETTING_KEY}' LIMIT 1`
    );
    const list: any[] = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
    return String(list[0]?.settingValue ?? "").trim().toLowerCase() === "true";
  } catch {
    return false;
  }
}

/** Load the policy for one run. Call once, pass the result down. */
export async function loadSendPolicy(): Promise<SendPolicy> {
  if (process.env.JOB_ALERTS_KILL === "true") {
    return { enabled: false, allowlist: ALLOWLIST, reason: "JOB_ALERTS_KILL is set — hard stop" };
  }
  const envOn = process.env.JOB_ALERTS_ENABLED === "true";
  const dbOn = await isEnabledInDb();
  if (!envOn && !dbOn) {
    return {
      enabled: false,
      allowlist: ALLOWLIST,
      reason: "the admin switch is OFF (app_settings.job_alerts_enabled)",
    };
  }
  return {
    enabled: true,
    allowlist: ALLOWLIST,
    reason: dbOn ? "the admin switch is ON" : "JOB_ALERTS_ENABLED is set for this process",
  };
}

/* ───────────────────────────── PRO AUDIENCE ───────────────────────────── */

export const PRO_AUDIENCE_KEY = "pro_alerts_audience";

/**
 * Who a PRO job is allowed to reach.
 *
 *   proven — only artists we have successfully emailed at least once before.
 *   all    — every eligible artist.
 *
 * This exists because PRO jobs go to the WHOLE artist list (see matching.ts),
 * and on 2026-11-30 about 2,940 of those 6,526 addresses had never been
 * successfully emailed at all: 2,913 came over from Bubble, and 2,273 of them
 * are on gmail.com. Mailing that many unvalidated addresses in one run risks a
 * bounce rate around 3-4% — above the 2-3% where Gmail starts throttling — and
 * the damage would not stay inside job alerts. A throttled sending domain also
 * delays booking confirmations and invoices to paying customers.
 *
 * So the default is `proven`, and it is deliberately the fail-safe: an absent
 * row, an unreadable value or a database error all read as `proven`. Opening up
 * to `all` has to be a deliberate act, the same as the master switch.
 *
 * Note what "proven" leans on. A `sent` row means SendGrid ACCEPTED the
 * message, not that a human read it — but bounces and spam reports flow back
 * through the webhook into email_suppressions, which every send already
 * filters on. So "has been sent to, and is not suppressed" really does mean
 * "we mailed this address and it did not blow up".
 */
export type ProAudience = "proven" | "all";

export async function loadProAudience(): Promise<ProAudience> {
  try {
    const db = await getDb();
    if (!db) return "proven";
    const rows: any = await db.execute(
      `SELECT settingValue FROM app_settings WHERE settingKey = '${PRO_AUDIENCE_KEY}' LIMIT 1`
    );
    const list: any[] = Array.isArray(rows) ? (Array.isArray(rows[0]) ? rows[0] : rows) : [];
    return String(list[0]?.settingValue ?? "").trim().toLowerCase() === "all" ? "all" : "proven";
  } catch {
    return "proven";
  }
}

export type SendDecision =
  | { send: true }
  | { send: false; reason: "dry_run" | "not_on_allowlist" };

/** The one question every send asks, immediately before dispatch. */
export function decideSend(policy: SendPolicy, email: string): SendDecision {
  if (!policy.enabled) return { send: false, reason: "dry_run" };
  if (policy.allowlist.length && !policy.allowlist.includes(email.trim().toLowerCase())) {
    return { send: false, reason: "not_on_allowlist" };
  }
  return { send: true };
}

/** One-line banner so no run is ever ambiguous about what it just did. */
export function describeMode(policy: SendPolicy): string {
  if (!policy.enabled) return `DRY RUN — ${policy.reason}. Nothing will be sent to anyone.`;
  if (policy.allowlist.length) {
    return `LIVE, ALLOWLIST ONLY (${policy.reason}) — only: ${policy.allowlist.join(", ")}`;
  }
  return `LIVE — SENDING TO REAL ARTISTS (${policy.reason}). No allowlist is set.`;
}
