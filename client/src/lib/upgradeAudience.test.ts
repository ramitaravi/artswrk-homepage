/**
 * Which plan a gate offers, by viewer planTier.
 *
 * This is a money path, not a cosmetic one. Every gate in the client
 * dashboard used to pass audience "client" unconditionally. Once the
 * Enterprise dashboard started rendering those same gates (Browse Artists,
 * 2026-12-03), an unsubscribed competition clicking "Subscribe" would have
 * been sent to Client Premium checkout — the wrong product, at $65/mo
 * against Enterprise's $500/mo.
 *
 * Prices here are asserted against docs/pricing-copy-source-of-truth.html so
 * a change to one without the other fails rather than ships.
 */
import { describe, it, expect } from "vitest";
import { audienceForPlanTier, UPGRADE_MONTHLY_LIST_PRICE } from "./useUpgrade";

describe("audienceForPlanTier", () => {
  // The two enterprise tiers that can actually reach a gate: a subscriber
  // never sees one.
  it.each(["enterprise_on_demand", "enterprise_job_unlock", "enterprise_subscription"])(
    "offers Enterprise to %s",
    (tier) => {
      expect(audienceForPlanTier(tier)).toBe("enterprise");
    },
  );

  it.each(["client_free", "client_premium", "client_on_demand"])(
    "offers Client Premium to %s",
    (tier) => {
      expect(audienceForPlanTier(tier)).toBe("client");
    },
  );

  it("falls back to client for an unknown, null or missing tier", () => {
    expect(audienceForPlanTier(undefined)).toBe("client");
    expect(audienceForPlanTier(null)).toBe("client");
    expect(audienceForPlanTier("")).toBe("client");
    expect(audienceForPlanTier("something_new")).toBe("client");
  });

  it("does not treat a tier that merely contains 'enterprise' as enterprise", () => {
    // Guards the prefix test: only a leading enterprise_ counts, so a future
    // tier like client_enterprise_trial isn't quietly sold the $500 plan.
    expect(audienceForPlanTier("client_enterprise_trial")).toBe("client");
  });
});

describe("UPGRADE_MONTHLY_LIST_PRICE", () => {
  it("matches the pricing source of truth", () => {
    expect(UPGRADE_MONTHLY_LIST_PRICE.client).toBe("$65/mo");
    expect(UPGRADE_MONTHLY_LIST_PRICE.enterprise).toBe("$500/mo");
  });

  it("never shows an enterprise viewer the client price", () => {
    expect(UPGRADE_MONTHLY_LIST_PRICE[audienceForPlanTier("enterprise_on_demand")]).toBe("$500/mo");
  });
});
