/**
 * Artswrk Stripe Products
 * Centralised product/price definitions for job posting payments.
 *
 * ONE_TIME_POST  – posting a job is free (was $30, corrected 2026-08-29 per Ramita)
 * SUBSCRIPTION   – Monthly PRO subscription (Subscribe & Save)
 * BOOST          – Dynamic pricing: dailyBudget × durationDays
 */

// Auto-detects test vs. live mode from the configured secret key so one build
// can safely run in either environment. A test key must NEVER fall back to a
// live price ID: Stripe objects are mode-scoped and that checkout would fail.
export type StripeMode = "test" | "live" | "unknown";

export function getStripeMode(secret = process.env.STRIPE_SECRET_KEY ?? ""): StripeMode {
  if (secret.startsWith("sk_test_") || secret.startsWith("rk_test_")) return "test";
  if (secret.startsWith("sk_live_") || secret.startsWith("rk_live_")) return "live";
  return "unknown";
}

export function selectStripeModeValue({
  secret,
  testOverride,
  testFallback,
  liveValue,
}: {
  secret: string;
  testOverride?: string;
  testFallback: string;
  liveValue: string;
}): string {
  return getStripeMode(secret) === "test" ? (testOverride || testFallback) : liveValue;
}

function envOrLive(testEnvVar: string, testFallback: string, liveValue: string): string {
  return selectStripeModeValue({
    secret: process.env.STRIPE_SECRET_KEY ?? "",
    testOverride: process.env[testEnvVar],
    testFallback,
    liveValue,
  });
}

// Verified with read-only Stripe API calls against the configured test account
// on 2026-08-31. These identifiers are public configuration, not credentials.
export const STRIPE_TEST_FALLBACKS = {
  ARTIST_BASIC_PRODUCT: "prod_V9VrVvzmT0pbGw",
  ARTIST_BASIC_ANNUAL: "price_1U9CpjA91H1fWNkKoCL3vMss",
  ARTIST_BASIC_LEGACY_MONTHLY: "price_1Q5TV3A91H1fWNkKgMlvjVKw",
  ARTIST_PRO_PRODUCT: "prod_V9VrBXDwB8Qb3m",
  ARTIST_PRO_ANNUAL: "price_1U9CpkA91H1fWNkKz13Q9r0z",
  ARTIST_PRO_LEGACY_MONTHLY: "price_1U9CpkA91H1fWNkK7KqhnTAE",
  CLIENT_JOB_UNLOCK: "price_1UAHuvA91H1fWNkK6PuuU8nv",
  CLIENT_PREMIUM_MONTHLY: "price_1UAHuvA91H1fWNkK2eY7GKWg",
  CLIENT_PREMIUM_ANNUAL: "price_1UAHuwA91H1fWNkKNLPxiSGR",
  ENTERPRISE_ON_DEMAND_PRODUCT: "prod_V9VrQo8i6FY7Is",
  // The existing test Price is the retired $100 amount. Keep this empty so
  // test-mode checkout uses price_data at the current $150 amount instead.
  ENTERPRISE_ON_DEMAND: "",
  ENTERPRISE_SUBSCRIPTION_PRODUCT: "prod_V9Vrjw5wgJAjiP",
  // No matching $500/$5,000 test prices exist yet. Empty forces the checkout
  // helper's verified price_data fallback at the correct configured amount.
  ENTERPRISE_SUBSCRIPTION_MONTHLY: "",
  ENTERPRISE_SUBSCRIPTION_ANNUAL: "",
} as const;

export const STRIPE_PRODUCTS = {
  /** Posting a job is free (corrected 2026-08-29 per Ramita — was $30).
   * NOTE: server/routers.ts's createAndCheckout mutation still routes every
   * non-subscription post through this as a real Stripe Checkout session —
   * a $0 session works in Stripe but is an odd UX for something free. Left
   * as-is pending confirmation on whether the checkout step should be
   * skipped entirely for a free post rather than just charging $0. */
  ONE_TIME_POST: {
    name: "Artswrk Job Post",
    description: "Post a single job to 5,000+ artists in the Artswrk network.",
    amount: 0, // cents — free
    currency: "usd",
    mode: "payment" as const,
  },
  /** Monthly PRO subscription — Subscribe & Save */
  SUBSCRIPTION: {
    name: "Artswrk PRO Subscription",
    description: "Unlimited job posts + PRO features. Cancel anytime.",
    amount: 2900, // cents per month
    currency: "usd",
    mode: "subscription" as const,
    interval: "month" as const,
  },
  /**
   * Job Boost — dynamic pricing based on daily budget × duration days.
   * The actual amount is calculated at checkout time.
   */
  BOOST: {
    name: "Artswrk Job Boost",
    description: "Boost your job to the top of search results for maximum visibility.",
    currency: "usd",
    mode: "payment" as const,
  },
  /**
   * Artist Basic — annual-only unlock. $30/yr, unchanged in amount; the live
   * price ID below was given fresh by Ramita on 2026-08-28 as part of the
   * pricing rebuild (differs from the previously hardcoded fallback — trust
   * this value, it's the current source of truth from Stripe).
   * Verified via API against the DEV/test key on 2026-08-28: $30/yr, active. ✓
   * LIVE value NOT independently verified — no live-mode key available here;
   * double-check against the Stripe live dashboard before this ships.
   */
  ARTIST_BASIC: {
    productId: envOrLive("STRIPE_TEST_ARTIST_BASIC_PRODUCT_ID", STRIPE_TEST_FALLBACKS.ARTIST_BASIC_PRODUCT, "prod_Qcyd0J11o6fNHz"),
    name: "Artswrk Basic",
    description: "Apply to unlimited Artswrk jobs.",
    currency: "usd",
    mode: "subscription" as const,
    annual: {
      priceId: envOrLive("STRIPE_TEST_ARTIST_BASIC_ANNUAL_PRICE_ID", STRIPE_TEST_FALLBACKS.ARTIST_BASIC_ANNUAL, "price_1TW3qOA91H1fWNkK1nxKUvgR"),
      interval: "year" as const,
    },
    /** Not offered at checkout anymore — kept only so admin reporting
     * (admin.subscriptions) can still see existing grandfathered monthly
     * subscribers. Never reference this for a new checkout. */
    legacyMonthly: {
      priceId: envOrLive("STRIPE_TEST_ARTIST_BASIC_MONTHLY_PRICE_ID", STRIPE_TEST_FALLBACKS.ARTIST_BASIC_LEGACY_MONTHLY, "price_1Plig7A91H1fWNkKnH5qb40M"),
      interval: "month" as const,
    },
  },
  /**
   * Artist PRO — $110/yr or $10.99/mo.
   *
   * History: monthly was withdrawn 2026-08-28 to make PRO annual-only, then
   * brought back 2026-11-25 per Ramita. It is the SAME Stripe price the
   * grandfathered monthly subscribers are already on (verified live via the
   * API on 2026-11-25: price_1O7U0HA91H1fWNkKa9wA0v6X, $10.99/mo, active), so
   * there is no new/old monthly split to reconcile — everyone is on one price.
   *
   * The 7-day free trial is ANNUAL-ONLY and stays that way; monthly is the
   * low-commitment entry point and carries no trial. Annual saves ~17%
   * ($110 vs $131.88).
   * Verified via API against the DEV/test key on 2026-08-28: $110/yr, active. ✓
   */
  ARTIST_PRO: {
    productId: envOrLive("STRIPE_TEST_ARTIST_PRO_PRODUCT_ID", STRIPE_TEST_FALLBACKS.ARTIST_PRO_PRODUCT, "prod_OvKXdVHLUpHLCn"),
    name: "Artswrk PRO",
    description: "PRO jobs ($500+ bookings), direct client messaging, priority placement, and partner discounts.",
    currency: "usd",
    mode: "subscription" as const,
    annual: {
      priceId: envOrLive("STRIPE_TEST_ARTIST_PRO_ANNUAL_PRICE_ID", STRIPE_TEST_FALLBACKS.ARTIST_PRO_ANNUAL, "price_1O7Ts6A91H1fWNkKVlYhqdAi"),
      paymentLinkId: "plink_1RJFokA91H1fWNkKYbrlxLUH",
      interval: "year" as const,
      /** Free trial length in days. 0/undefined = no trial. Set here so both
       * checkout creation and the "your trial ends soon" reminder email read
       * the same source of truth. */
      trialPeriodDays: 7,
    },
    /** Offered at checkout again as of 2026-11-25. No trial — see the note on
     * ARTIST_PRO above. Admin reporting (admin.subscriptions) reads this same
     * price to list the long-standing monthly subscribers, who are on it too. */
    monthly: {
      priceId: envOrLive("STRIPE_TEST_ARTIST_PRO_MONTHLY_PRICE_ID", STRIPE_TEST_FALLBACKS.ARTIST_PRO_LEGACY_MONTHLY, "price_1O7U0HA91H1fWNkKa9wA0v6X"),
      paymentLinkId: "plink_1OKZtSA91H1fWNkKgr12Dkow",
      interval: "month" as const,
      /** Annual-only perk; spelled out here so nothing infers a trial.
       *
       * DO NOT re-add a Stripe "subscription upsell" from this price to the
       * annual one. Stripe's upsell puts a "Save $22 with annual billing"
       * toggle on the monthly Checkout page, but per Stripe's own docs the
       * trial length doesn't change when the customer flips it — the session
       * was created from this price, with no trial, so they landed on $110
       * paying immediately while the annual link next to it gave 7 free days.
       * The trial is fixed at session creation and can't be made conditional
       * on which price they pick, so one session can't serve both rules.
       * The upsell was configured in the Dashboard on 2026-11-28 and removed
       * on 2026-12-02 (POST /v1/prices/... 4:54:56 PM) to keep the trial
       * annual-only. Both intervals are still offered side by side in the
       * Settings plan picker, which creates the correct session for each. */
      trialPeriodDays: 0,
    },
  },
  /**
   * Client on-demand job unlock — $40/job. Confirmed correct by Ramita
   * 2026-08-29 (a deliberate price increase, not a bug) — reverted my
   * earlier mistaken "fix" to $30 back to $40.
   *
   * The hardcoded fallback ID below is LIVE-mode — verified 2026-08-31 by
   * calling stripe.prices.retrieve() against the test key, which throws
   * "a similar object exists in live mode." A real STRIPE_TEST_ price was
   * created via the API and added to .env so this actually works in dev —
   * the comment this replaced claimed it had been verified in test mode;
   * it hadn't.
   */
  CLIENT_JOB_UNLOCK: {
    productId: undefined as string | undefined,
    priceId: envOrLive("STRIPE_TEST_CLIENT_JOB_UNLOCK_PRICE_ID", STRIPE_TEST_FALLBACKS.CLIENT_JOB_UNLOCK, "price_1U9Xp0A91H1fWNkK8maYo0vu"),
    name: "Artswrk Job Unlock",
    description: "Unlock all applicants for this job — no recurring charge.",
    amount: 4000, // $40 in cents (price_data fallback only — priceId above is what's actually used)
    currency: "usd",
    mode: "payment" as const,
  },
  /**
   * Message one artist without subscribing — $40 one-time (Dec 2026, per
   * Mandy). No Stripe Price exists yet, so checkout uses price_data at this
   * amount; set STRIPE_ARTIST_UNLOCK_PRICE_ID to pin a real Price later.
   */
  ARTIST_UNLOCK: {
    productId: undefined as string | undefined,
    priceId: process.env.STRIPE_ARTIST_UNLOCK_PRICE_ID || "",
    name: "Artswrk Artist Unlock",
    description: "Message this artist directly — one-time, no subscription.",
    amount: 4000,
    currency: "usd",
    mode: "payment" as const,
  },
  /**
   * Client Premium subscription — $65/mo or $650/yr.
   * Same fallback-was-live-mode issue as CLIENT_JOB_UNLOCK above, same fix:
   * real STRIPE_TEST_ prices created via the API and added to .env 2026-08-31.
   */
  CLIENT_PREMIUM: {
    productId: undefined as string | undefined,
    name: "Artswrk Premium",
    description: "Unlimited applicant unlocks for all your jobs.",
    currency: "usd",
    mode: "subscription" as const,
    monthly: {
      priceId: envOrLive("STRIPE_TEST_CLIENT_PREMIUM_MONTHLY_PRICE_ID", STRIPE_TEST_FALLBACKS.CLIENT_PREMIUM_MONTHLY, "price_1U9XllA91H1fWNkKpfoRcNHt"),
      amount: 6500, // $65/mo in cents (price_data fallback only)
      interval: "month" as const,
    },
    annual: {
      priceId: envOrLive("STRIPE_TEST_CLIENT_PREMIUM_ANNUAL_PRICE_ID", STRIPE_TEST_FALLBACKS.CLIENT_PREMIUM_ANNUAL, "price_1U9XmUA91H1fWNkKWASXTggj"),
      amount: 65000, // $650/yr in cents (price_data fallback only)
      interval: "year" as const,
    },
  },
  /**
   * Enterprise On-Demand — $150 per job to unlock candidate list (raised from $100 on 2026-09-14).
   * Product: prod_TxJ7FkYDtKrFS1
   * Price ID: price_1TLjk9A91H1fWNkKHG3jsruZ (hardcoded like every other live price; the old
   * ENTERPRISE_JOB_UNLOCK_PRICE_ID env var pointed at the $100 price and is no longer read)
   */
  ENTERPRISE_ON_DEMAND: {
    productId: envOrLive("STRIPE_TEST_ENTERPRISE_ON_DEMAND_PRODUCT_ID", STRIPE_TEST_FALLBACKS.ENTERPRISE_ON_DEMAND_PRODUCT, "prod_TxJ7FkYDtKrFS1"),
    paymentLinkId: "plink_1SzOVjA91H1fWNkKiqwN8q1j",
    priceId: envOrLive("STRIPE_TEST_ENTERPRISE_ON_DEMAND_PRICE_ID", STRIPE_TEST_FALLBACKS.ENTERPRISE_ON_DEMAND, "price_1TLjk9A91H1fWNkKHG3jsruZ"),
    name: "Artswrk Enterprise — View Candidates",
    description: "Unlock candidate list for one PRO job posting.",
    amount: 15000, // $150 in cents (test-mode price_data fallback until a matching test Price exists)
    currency: "usd",
    mode: "payment" as const,
  },
  /**
   * Enterprise Subscription — LIST price $500/mo or $5,000/yr as of
   * 2026-08-28 (up from $250/$2,500). The 50%-off "OG" discount is applied
   * via a Stripe Promotion Code at checkout (allow_promotion_codes), not a
   * separate lower price — existing customers' subscriptions stay on the OLD
   * $250/$2,500 price object untouched, so this change costs them nothing.
   * Product: prod_Tmmk8mzn4uw8G8
   *
   * ⚠️ KNOWN GAP, confirmed via the Stripe API on 2026-08-28: the existing
   * TEST-mode prices (env STRIPE_TEST_ENTERPRISE_SUB_MONTHLY_PRICE_ID /
   * _ANNUAL_PRICE_ID) are still $250/mo and $2,500/yr — the OLD amounts.
   * No test-mode $500/$5,000 prices exist yet. Until new test prices are
   * created and those env vars updated, local/dev checkout for this tier
   * will test the OLD pricing even though live now points at the new
   * amounts. Do not treat dev testing of this tier as validating live.
   */
  ENTERPRISE_SUBSCRIPTION: {
    productId: envOrLive("STRIPE_TEST_ENTERPRISE_SUBSCRIPTION_PRODUCT_ID", STRIPE_TEST_FALLBACKS.ENTERPRISE_SUBSCRIPTION_PRODUCT, "prod_Tmmk8mzn4uw8G8"),
    name: "Artswrk Enterprise Subscription",
    description: "Unlimited PRO job postings and candidate access.",
    currency: "usd",
    mode: "subscription" as const,
    monthly: {
      priceId: envOrLive("STRIPE_TEST_ENTERPRISE_SUB_MONTHLY_PRICE_ID", STRIPE_TEST_FALLBACKS.ENTERPRISE_SUBSCRIPTION_MONTHLY, "price_1SpDBOA91H1fWNkKcTd35SHv"),
      amount: 50000, // $500 in cents (price_data fallback only)
      interval: "month" as const,
    },
    annual: {
      priceId: envOrLive("STRIPE_TEST_ENTERPRISE_SUB_ANNUAL_PRICE_ID", STRIPE_TEST_FALLBACKS.ENTERPRISE_SUBSCRIPTION_ANNUAL, "price_1SpDB0A91H1fWNkKIZKyxi6P"),
      amount: 500000, // $5,000 in cents (price_data fallback only)
      interval: "year" as const,
    },
  },
} as const;

/**
 * Calculate the total boost cost in cents.
 * dailyBudget is in dollars, durationDays is number of days.
 */
export function calcBoostTotal(dailyBudget: number, durationDays: number): number {
  return Math.round(dailyBudget * durationDays * 100); // convert to cents
}

/**
 * Estimate expected views based on daily budget and duration.
 * Rough model: $1/day ≈ 15–25 views/day.
 */
export function estimateViews(dailyBudget: number, durationDays: number): { min: number; max: number } {
  const perDayMin = Math.round(dailyBudget * 15);
  const perDayMax = Math.round(dailyBudget * 25);
  return { min: perDayMin * durationDays, max: perDayMax * durationDays };
}

/**
 * Estimate expected applicants based on daily budget and duration.
 * Rough model: $1/day ≈ 0.5–1 applicant total.
 */
export function estimateApplicants(dailyBudget: number, durationDays: number): { min: number; max: number } {
  const totalMin = Math.max(1, Math.round(dailyBudget * durationDays * 0.5));
  const totalMax = Math.max(2, Math.round(dailyBudget * durationDays * 1.0));
  return { min: totalMin, max: totalMax };
}

/**
 * Determine performance tier and featured placement eligibility.
 */
export function getPerformanceTier(dailyBudget: number): {
  tier: "Low" | "Moderate" | "High" | "Premium";
  color: string;
  message: string;
  featuredPlacements: boolean;
  progressPct: number;
} {
  if (dailyBudget < 10) {
    return {
      tier: "Low",
      color: "#9ca3af",
      message: "Increase to $15+ for better reach.",
      featuredPlacements: false,
      progressPct: 15,
    };
  } else if (dailyBudget < 25) {
    return {
      tier: "Moderate",
      color: "#F25722",
      message: "Your budget is moderate. Increase to $25+ to be competitive.",
      featuredPlacements: false,
      progressPct: 40,
    };
  } else if (dailyBudget < 50) {
    return {
      tier: "High",
      color: "#16a34a",
      message: "Great reach! You'll appear near the top of results.",
      featuredPlacements: true,
      progressPct: 70,
    };
  } else {
    return {
      tier: "Premium",
      color: "#7c3aed",
      message: "Maximum visibility — featured placement guaranteed.",
      featuredPlacements: true,
      progressPct: 100,
    };
  }
}
