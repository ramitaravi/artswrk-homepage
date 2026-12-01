/**
 * Routing tests for applyCheckoutSessionCompleted.
 *
 * Every checkout that carries `job_id` used to fall through to the "a new job
 * was posted" branch unless it was explicitly excluded. enterprise_job_unlock
 * never was, so unlocking a job re-activated it and emailed the BUYER "Your
 * job is live!" about a listing someone else wrote — while the unlock itself
 * went unrecorded, because that write sat behind a `session.customer` check
 * and Checkout leaves `customer` null when it doesn't need one.
 *
 * These tests pin the routing so the next event type added can't repeat it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const db = {
  activateJob: vi.fn(),
  activateBoost: vi.fn(),
  saveClientStripeCustomerId: vi.fn(),
  saveClientSubscriptionId: vi.fn(),
  getJobById: vi.fn().mockResolvedValue({ id: 1920001, description: "d", locationAddress: "New York, NY, USA" }),
  getUserById: vi.fn().mockResolvedValue({ id: 30001, email: "poster@example.test", firstName: "Pat" }),
  saveArtistStripeCustomerId: vi.fn(),
  saveArtistProSubscription: vi.fn(),
  saveArtistBasicSubscription: vi.fn(),
  recordEnterpriseJobUnlock: vi.fn(),
  createClientJobUnlock: vi.fn(),
  saveEnterpriseStripeCustomerId: vi.fn(),
  saveEnterpriseSubscription: vi.fn(),
  getMasterServiceTypeName: vi.fn().mockResolvedValue("Dance Teacher"),
};
vi.mock("./db", () => db);

const sendJobPostedEmail = vi.fn().mockResolvedValue(true);
vi.mock("./email", () => ({ sendJobPostedEmail: (...a: any[]) => sendJobPostedEmail(...a) }));
vi.mock("./jobAlerts/lastMinute", () => ({
  maybeSendLastMinute: vi.fn().mockResolvedValue({ eligible: false, sent: 0, capped: 0, skipped: 0 }),
}));

const { applyCheckoutSessionCompleted } = await import("./checkoutEffects");

/** A completed Checkout Session with no Customer — what Stripe sends back for a
 *  one-off card payment created with `customer_creation: "if_required"`. */
const unlockSession = (over: Record<string, any> = {}) => ({
  id: "cs_live_test",
  customer: null,
  subscription: null,
  payment_intent: "pi_test",
  amount_total: 15000,
  metadata: { type: "enterprise_job_unlock", job_id: "1920001", user_id: "332970004" },
  ...over,
});

beforeEach(() => vi.clearAllMocks());

describe("enterprise_job_unlock", () => {
  it("records the unlock even though the session has no customer", async () => {
    await applyCheckoutSessionCompleted(unlockSession());
    expect(db.recordEnterpriseJobUnlock).toHaveBeenCalledWith({
      clientUserId: 332970004,
      jobId: 1920001,
      stripeSessionId: "cs_live_test",
      stripePaymentIntentId: "pi_test",
      amountCents: 15000,
    });
  });

  it("does not re-activate the job or email the buyer that it is live", async () => {
    await applyCheckoutSessionCompleted(unlockSession());
    expect(db.activateJob).not.toHaveBeenCalled();
    expect(sendJobPostedEmail).not.toHaveBeenCalled();
  });

  it("files the customer id on the enterprise column, never the client one", async () => {
    await applyCheckoutSessionCompleted(unlockSession({ customer: "cus_test" }));
    expect(db.saveEnterpriseStripeCustomerId).toHaveBeenCalledWith(332970004, "cus_test");
    expect(db.saveClientStripeCustomerId).not.toHaveBeenCalled();
  });
});

describe("the other job_id-carrying checkouts still route correctly", () => {
  it("client_job_unlock records an unlock and does not activate", async () => {
    await applyCheckoutSessionCompleted(
      unlockSession({ metadata: { type: "client_job_unlock", job_id: "500", user_id: "42" }, amount_total: 4000 })
    );
    expect(db.createClientJobUnlock).toHaveBeenCalled();
    expect(db.activateJob).not.toHaveBeenCalled();
    expect(sendJobPostedEmail).not.toHaveBeenCalled();
  });

  it("boost activates the boost and does not activate the job", async () => {
    await applyCheckoutSessionCompleted(
      unlockSession({ metadata: { type: "boost", job_id: "500", user_id: "42" } })
    );
    expect(db.activateBoost).toHaveBeenCalled();
    expect(db.activateJob).not.toHaveBeenCalled();
  });

  it("a genuine paid job post DOES activate and email — the branch still works", async () => {
    await applyCheckoutSessionCompleted(
      unlockSession({ metadata: { job_id: "1920001", user_id: "30001" } })
    );
    expect(db.activateJob).toHaveBeenCalledWith(1920001);
    expect(sendJobPostedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "poster@example.test", firstName: "Pat" })
    );
  });
});
