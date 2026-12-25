/**
 * MARKETING EMAIL SIGN-UP — double opt-in
 * ─────────────────────────────────────────────────────────────────────────────
 * Form → saved as pending → confirmation email → person clicks Confirm → added
 * to one dedicated Brevo list. Nothing reaches Brevo before that click.
 *
 * Env:
 *   TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY  Cloudflare Turnstile. Either one
 *     missing = the form refuses sign-ups rather than running without a CAPTCHA.
 *   BREVO_OPTIN_LIST_ID  A NEW Brevo list used for nothing else. Missing =
 *     confirmations are still recorded and wait for the nightly retry.
 */
import crypto from "crypto";
import net from "net";
import type { Request } from "express";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { emailMarketingConsents, type EmailMarketingConsent } from "../drizzle/schema";
import {
  CONFIRM_TTL_DAYS, CONSENT_TEXT, EMAIL_SIGNUP_CONFIRM_PATH, EMAIL_SIGNUP_PATH, type ConsentRole,
} from "@shared/emailConsent";
import { addConfirmedSubscriber, getBlockedListMembers } from "./brevo";
import { sendMarketingConfirmationEmail } from "./email";
import { APP_URL } from "./emailTemplates";
import { getDb } from "./db";

const HOUR = 60 * 60 * 1000;
/** High on purpose: a studio, a convention or an expo booth shares one address. */
export const MAX_PER_IP_PER_HOUR = 30;
/** Stops the form being used to flood somebody else's inbox. */
export const MAX_EMAILS_PER_ADDRESS_PER_DAY = 3;

export const hashToken = (token: string) =>
  crypto.createHash("sha256").update(token).digest("hex");

export function turnstileConfig() {
  const siteKey = process.env.TURNSTILE_SITE_KEY ?? "";
  const secretKey = process.env.TURNSTILE_SECRET_KEY ?? "";
  return { siteKey, secretKey, ready: Boolean(siteKey && secretKey) };
}

export function optInListId(): number | null {
  const id = Number(process.env.BREVO_OPTIN_LIST_ID);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** The app sits behind a proxy, so the socket address is the proxy's. */
export function clientInfo(req: Request): { ip: string | null; userAgent: string | null } {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  const candidates = [String(req.headers["cf-connecting-ip"] ?? "").trim(), forwarded, req.socket?.remoteAddress ?? ""];
  return {
    ip: candidates.find((c) => net.isIP(c) !== 0) ?? null,
    userAgent: String(req.headers["user-agent"] ?? "").slice(0, 512) || null,
  };
}

/** False on any doubt: missing keys, network failure, or a "no" from Cloudflare. */
export async function verifyTurnstile(response: string, ip: string | null): Promise<boolean> {
  const { secretKey, ready } = turnstileConfig();
  if (!ready || !response) return false;
  try {
    const body = new URLSearchParams({ secret: secretKey, response });
    if (ip) body.set("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST", body, signal: AbortSignal.timeout(10_000),
    });
    return res.ok && ((await res.json()) as { success?: boolean }).success === true;
  } catch (err) {
    console.error("[email-consent] CAPTCHA check failed:", (err as Error).message);
    return false;
  }
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  return db;
}

export type SignupResult = "ok" | "captcha_failed" | "rate_limited" | "email_failed";

export async function startSignup(input: {
  email: string; firstName: string; role: ConsentRole; captchaToken: string;
  ip: string | null; userAgent: string | null;
}): Promise<SignupResult> {
  if (!(await verifyTurnstile(input.captchaToken, input.ip))) return "captcha_failed";

  const db = await requireDb();
  const t = emailMarketingConsents;
  const now = Date.now();
  const email = input.email.trim().toLowerCase();
  const firstName = input.firstName.trim();
  const count = sql<number>`count(*)`;

  if (input.ip) {
    const [row] = await db.select({ n: count }).from(t)
      .where(and(eq(t.ipAddress, input.ip), gt(t.createdAt, new Date(now - HOUR))));
    if (Number(row.n) >= MAX_PER_IP_PER_HOUR) return "rate_limited";
  }

  // Over the per-address limit answers "ok" without sending. Saying otherwise
  // would tell a stranger that this address has been signed up before.
  const [sent] = await db.select({ n: count }).from(t)
    .where(and(eq(t.email, email), gt(t.confirmationSentAt, new Date(now - 24 * HOUR))));
  if (Number(sent.n) >= MAX_EMAILS_PER_ADDRESS_PER_DAY) return "ok";

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  await db.insert(t).values({
    email, firstName, role: input.role,
    consentText: CONSENT_TEXT, sourcePage: EMAIL_SIGNUP_PATH,
    ipAddress: input.ip, userAgent: input.userAgent,
    tokenHash, tokenExpiresAt: new Date(now + CONFIRM_TTL_DAYS * 24 * HOUR),
  });

  const delivered = await sendMarketingConfirmationEmail({
    to: email, firstName, role: input.role,
    confirmUrl: `${APP_URL}${EMAIL_SIGNUP_CONFIRM_PATH}?token=${token}`,
  });
  if (!delivered) return "email_failed";
  await db.update(t).set({ confirmationSentAt: new Date() }).where(eq(t.tokenHash, tokenHash));
  return "ok";
}

export type ConfirmResult = "confirmed" | "used" | "invalid";

/** The conditions live in the UPDATE, so two clicks at once can't both win. */
export async function confirmSignup(
  token: string, info: { ip: string | null; userAgent: string | null },
): Promise<ConfirmResult> {
  const db = await requireDb();
  const t = emailMarketingConsents;
  const tokenHash = hashToken(token);
  const now = new Date();
  const [result]: any = await db.update(t)
    .set({ confirmedAt: now, confirmedIpAddress: info.ip, confirmedUserAgent: info.userAgent })
    .where(and(eq(t.tokenHash, tokenHash), isNull(t.confirmedAt), gt(t.tokenExpiresAt, now)));

  const [row] = await db.select().from(t).where(eq(t.tokenHash, tokenHash)).limit(1);
  if (!result?.affectedRows) return row?.confirmedAt ? "used" : "invalid";

  await pushToBrevo(row);
  return "confirmed";
}

/** Never throws: the consent record is what matters, and the retry picks this up. */
export async function pushToBrevo(row: EmailMarketingConsent): Promise<boolean> {
  if (!row.confirmedAt || row.unsubscribedAt) return false;
  const db = await requireDb();
  const t = emailMarketingConsents;
  try {
    const listId = optInListId();
    if (!listId) throw new Error("BREVO_OPTIN_LIST_ID is not set");
    const { wasBlocked } = await addConfirmedSubscriber({ email: row.email, firstName: row.firstName, listId });
    if (wasBlocked) console.log(`[email-consent] consent #${row.id}: Brevo block lifted after confirmation`);
    await db.update(t).set({
      brevoSyncedAt: new Date(), brevoLastError: null,
      ...(wasBlocked ? { brevoUnblockedAt: new Date() } : {}),
    }).where(eq(t.id, row.id));
    return true;
  } catch (err) {
    const message = (err as Error).message;
    console.error(`[email-consent] consent #${row.id} not sent to Brevo yet: ${message}`);
    await db.update(t).set({ brevoLastError: message.slice(0, 512) }).where(eq(t.id, row.id))
      .catch((e: Error) => console.error("[email-consent] could not record the error:", e.message));
    return false;
  }
}

/**
 * Nightly, alongside the Brevo suppression sync:
 *   1. record who has unsubscribed from the opt-in list since confirming
 *   2. retry confirmed people Brevo didn't accept the first time
 * Unsubscribes go first so a retry can never undo one.
 */
export async function runConsentMaintenance(): Promise<{ unsubscribed: number; retried: number; synced: number }> {
  const out = { unsubscribed: 0, retried: 0, synced: 0 };
  const listId = optInListId();
  if (!listId) return out;
  const db = await requireDb();
  const t = emailMarketingConsents;

  // Read the clock first: someone who re-confirms while the list is being
  // fetched must not be marked unsubscribed from a stale answer.
  const asOf = new Date();
  const blocked = await getBlockedListMembers(listId);
  for (let i = 0; i < blocked.length; i += 500) {
    const [r]: any = await db.update(t).set({ unsubscribedAt: new Date() }).where(and(
      inArray(t.email, blocked.slice(i, i + 500)),
      isNotNull(t.confirmedAt), lte(t.confirmedAt, asOf), isNotNull(t.brevoSyncedAt), isNull(t.unsubscribedAt),
    ));
    out.unsubscribed += r?.affectedRows ?? 0;
  }

  const owed = await db.select().from(t)
    .where(and(isNotNull(t.confirmedAt), isNull(t.brevoSyncedAt), isNull(t.unsubscribedAt)))
    .orderBy(asc(t.id)).limit(500);
  for (const row of owed) {
    out.retried++;
    if (await pushToBrevo(row)) out.synced++;
  }
  console.log(`[email-consent] ${out.unsubscribed} unsubscribed, ${out.synced}/${out.retried} retries synced`);
  return out;
}
