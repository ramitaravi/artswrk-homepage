/**
 * Artist PRO bills annually ($110/yr, 7-day trial) or monthly ($10.99/mo, no
 * trial). Monthly was withdrawn 2026-08-28 and brought back 2026-11-25.
 *
 * Two things these pin down, both of which cost real money if they slip:
 *   1. The interval picks the right Stripe PRICE. Sending someone who chose
 *      monthly to the annual price charges them $110 up front.
 *   2. The trial is ANNUAL-ONLY. Attaching it to monthly gives away a free
 *      week on a $10.99 plan, and the price IDs alone wouldn't catch it.
 *
 * Omitting the interval must keep billing annually, so the call sites that
 * predate monthly can't start charging people differently by accident.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./_core/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./_core/env")>();
  return { ...actual, ENV: { ...actual.ENV, stripeSecretKey: "sk_test_dummy_for_price_assertions" } };
});

const created: any[] = [];
vi.mock("stripe", () => ({
  default: class {
    checkout = {
      sessions: {
        create: async (params: any) => {
          created.push(params);
          return { id: "cs_test_123", url: "https://checkout.stripe.com/c/pay/cs_test_123" };
        },
      },
    };
  },
}));

import { createArtistProCheckoutSession } from "./stripe";
import { STRIPE_PRODUCTS } from "./stripe-products";

const ORIGIN = "https://app.artswrk.com";
const last = () => created[created.length - 1];
const priceOf = () => last().line_items[0].price;

beforeEach(() => { created.length = 0; });

describe("artist PRO billing interval", () => {
  it("charges the annual price when no interval is given", async () => {
    await createArtistProCheckoutSession({ userId: 1, origin: ORIGIN } as any);
    expect(priceOf()).toBe(STRIPE_PRODUCTS.ARTIST_PRO.annual.priceId);
    expect(last().metadata.interval).toBe("year");
  });

  it("charges the annual price for interval 'year'", async () => {
    await createArtistProCheckoutSession({ userId: 1, origin: ORIGIN, interval: "year" } as any);
    expect(priceOf()).toBe(STRIPE_PRODUCTS.ARTIST_PRO.annual.priceId);
  });

  it("charges the monthly price for interval 'month'", async () => {
    await createArtistProCheckoutSession({ userId: 1, origin: ORIGIN, interval: "month" } as any);
    expect(priceOf()).toBe(STRIPE_PRODUCTS.ARTIST_PRO.monthly.priceId);
    expect(priceOf()).not.toBe(STRIPE_PRODUCTS.ARTIST_PRO.annual.priceId);
    expect(last().metadata.interval).toBe("month");
  });
});

describe("the free trial is annual-only", () => {
  it("attaches the trial to the annual plan", async () => {
    await createArtistProCheckoutSession({ userId: 1, origin: ORIGIN, interval: "year" } as any);
    expect(last().subscription_data?.trial_period_days)
      .toBe(STRIPE_PRODUCTS.ARTIST_PRO.annual.trialPeriodDays);
  });

  it("gives the monthly plan no trial at all", async () => {
    await createArtistProCheckoutSession({ userId: 1, origin: ORIGIN, interval: "month" } as any);
    expect(last().subscription_data).toBeUndefined();
  });

  it("keeps monthly's configured trial at zero — the guard the code reads", async () => {
    expect(STRIPE_PRODUCTS.ARTIST_PRO.monthly.trialPeriodDays).toBe(0);
  });
});
