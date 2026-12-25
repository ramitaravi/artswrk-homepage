/**
 * Double opt-in rules. The database cases need a throwaway MySQL/MariaDB with
 * migration 0063 applied, named by CONSENT_TEST_DATABASE_URL. They never read
 * DATABASE_URL, so they can't write to production by accident.
 */
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/mysql2";
import { eq } from "drizzle-orm";
import mysql from "mysql2/promise";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { emailMarketingConsents as t } from "../drizzle/schema";
import { CONSENT_TEXT } from "@shared/emailConsent";

const TEST_DB = process.env.CONSENT_TEST_DATABASE_URL;
const m = vi.hoisted(() => ({ db: null as any, send: vi.fn(), add: vi.fn(), blocked: vi.fn() }));
vi.mock("./db", () => ({ getDb: async () => m.db }));
vi.mock("./brevo", () => ({ addConfirmedSubscriber: m.add, getBlockedListMembers: m.blocked }));
vi.mock("./email", () => ({ sendMarketingConfirmationEmail: m.send }));

import {
  clientInfo, confirmSignup, hashToken, MAX_EMAILS_PER_ADDRESS_PER_DAY, MAX_PER_IP_PER_HOUR, runConsentMaintenance, startSignup,
} from "./emailConsent";
import { emailConsentRouter } from "./routers/emailConsent";

const info = { ip: "203.0.113.9", userAgent: "test" };
const person = { email: "Dancer@Example.com ", firstName: "Maya", role: "artist" as const, captchaToken: "x", ...info };
const captcha = (success: boolean) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success }))));
const caller = () => emailConsentRouter.createCaller({ req: { headers: {}, socket: {} }, res: {}, user: null } as any);

beforeEach(() => {
  vi.stubEnv("TURNSTILE_SITE_KEY", "site");
  vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
  vi.stubEnv("BREVO_OPTIN_LIST_ID", "900");
  m.send.mockReset().mockResolvedValue(true);
  m.add.mockReset().mockResolvedValue({ wasBlocked: false });
  m.blocked.mockReset().mockResolvedValue([]);
  captcha(true);
});

describe("the form", () => {
  const page = readFileSync("client/src/pages/EmailSignup.tsx", "utf8");
  it("uses Brevo's exact wording and starts unticked", () => {
    expect(CONSENT_TEXT).toBe("I agree to receive marketing emails from Artswrk.");
    expect(page).toContain("[consent, setConsent] = useState(false)");
    expect(page).toContain('href="/privacy-policy"');
  });
  it.each([undefined, false])("refuses consent = %s on the server", async (consent) => {
    await expect(caller().signup({
      firstName: "Maya", email: "a@b.co", role: "artist", captchaToken: "x", consent,
    } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(m.send).not.toHaveBeenCalled();
  });
});

describe("CAPTCHA", () => {
  it("refuses a failed check", async () => {
    captcha(false);
    expect(await startSignup(person)).toBe("captcha_failed");
  });
  it("refuses when Cloudflare can't be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await startSignup(person)).toBe("captcha_failed");
  });
  it.each(["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"])("refuses, and hides the form, without %s", async (key) => {
    vi.stubEnv(key, "");
    expect(await startSignup(person)).toBe("captcha_failed");
    expect(await caller().config()).toEqual({ siteKey: null });
    expect(m.send).not.toHaveBeenCalled();
  });
});

it("reads the visitor's address through the proxy and ignores junk", () => {
  const req = (headers: any) => ({ headers, socket: { remoteAddress: "10.0.0.1" } }) as any;
  expect(clientInfo(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.2" })).ip).toBe("203.0.113.9");
  expect(clientInfo(req({ "x-forwarded-for": "junk" })).ip).toBe("10.0.0.1");
});

describe.skipIf(!TEST_DB)("double opt-in (database)", () => {
  const pool = TEST_DB ? mysql.createPool({ uri: TEST_DB, timezone: "Z" }) : null!;
  pool?.on("connection", (c: any) => c.query("SET time_zone = '+00:00'"));
  afterAll(() => pool?.end());
  beforeEach(async () => { m.db = drizzle(pool as any); await m.db.delete(t); });

  const rows = () => m.db.select().from(t).orderBy(t.id);
  const sentToken = (n = 0) => new URL(m.send.mock.calls[n][0].confirmUrl).searchParams.get("token")!;

  it("saves proof, stores only the token's hash, and tells Brevo nothing yet", async () => {
    expect(await startSignup(person)).toBe("ok");
    const [row] = await rows();
    expect(row).toMatchObject({
      email: "dancer@example.com", consentText: CONSENT_TEXT, sourcePage: "/email-signup",
      ipAddress: info.ip, confirmedAt: null, tokenHash: hashToken(sentToken()),
    });
    expect(JSON.stringify(row)).not.toContain(sentToken());
    await runConsentMaintenance();
    expect(m.add).not.toHaveBeenCalled();
  });

  it("adds them to the opt-in list only after confirming, and the link works once", async () => {
    await startSignup(person);
    expect(await confirmSignup(sentToken(), info)).toBe("confirmed");
    expect(m.add).toHaveBeenCalledWith({ email: "dancer@example.com", firstName: "Maya", listId: 900 });
    expect(await confirmSignup(sentToken(), info)).toBe("used");
    expect(m.add).toHaveBeenCalledTimes(1);
    expect((await rows())[0].brevoSyncedAt).not.toBeNull();
  });

  it("confirms once when two clicks land together", async () => {
    await startSignup(person);
    const r = await Promise.all([confirmSignup(sentToken(), info), confirmSignup(sentToken(), info)]);
    expect(r.sort()).toEqual(["confirmed", "used"]);
    expect(m.add).toHaveBeenCalledTimes(1);
  });

  it("refuses expired and unknown links", async () => {
    await startSignup(person);
    await m.db.update(t).set({ tokenExpiresAt: new Date(Date.now() - 5000) });
    expect(await confirmSignup(sentToken(), info)).toBe("invalid");
    expect(await confirmSignup("0".repeat(64), info)).toBe("invalid");
    expect(m.add).not.toHaveBeenCalled();
  });

  it("keeps the confirmation when Brevo fails, then retries", async () => {
    m.add.mockRejectedValueOnce(new Error("Brevo API error 500"));
    await startSignup(person);
    expect(await confirmSignup(sentToken(), info)).toBe("confirmed");
    expect((await rows())[0]).toMatchObject({ brevoSyncedAt: null, brevoLastError: "Brevo API error 500" });
    m.add.mockResolvedValue({ wasBlocked: true });
    expect(await runConsentMaintenance()).toMatchObject({ retried: 1, synced: 1 });
    const [row] = await rows();
    expect(row.brevoUnblockedAt).not.toBeNull();
    expect(row.brevoLastError).toBeNull();
  });

  it("records unsubscribes and never re-adds that person", async () => {
    await startSignup(person);
    await confirmSignup(sentToken(), info);
    await m.db.update(t).set({ confirmedAt: new Date(Date.now() - 60_000) });
    m.blocked.mockResolvedValue(["dancer@example.com"]);
    expect(await runConsentMaintenance()).toMatchObject({ unsubscribed: 1, retried: 0 });
    expect(m.add).toHaveBeenCalledTimes(1);
  });

  it("adds a row per sign-up, and quietly stops emailing one address", async () => {
    for (let i = 0; i < MAX_EMAILS_PER_ADDRESS_PER_DAY + 2; i++) expect(await startSignup(person)).toBe("ok");
    expect(m.send).toHaveBeenCalledTimes(MAX_EMAILS_PER_ADDRESS_PER_DAY);
    expect(await rows()).toHaveLength(MAX_EMAILS_PER_ADDRESS_PER_DAY);
  });

  it("limits sign-ups from one connection", async () => {
    for (let i = 0; i < MAX_PER_IP_PER_HOUR; i++) await startSignup({ ...person, email: `p${i}@example.com` });
    expect(await startSignup({ ...person, email: "one-more@example.com" })).toBe("rate_limited");
    expect(await startSignup({ ...person, ip: "203.0.113.10" })).toBe("ok");
  });

  it("says so when the confirmation email can't be sent", async () => {
    m.send.mockResolvedValue(false);
    expect(await startSignup(person)).toBe("email_failed");
    const [row] = await m.db.select().from(t).where(eq(t.email, "dancer@example.com"));
    expect(row.confirmationSentAt).toBeNull();
  });
});
