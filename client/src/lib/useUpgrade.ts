/*
 * ARTSWRK — THE UPGRADE FLOW
 *
 * One hook behind every "upgrade" button on the site. Click it, you go to
 * Stripe. That's the whole contract, and it's the same everywhere.
 *
 * Before this, a premium CTA did one of four different things depending on
 * which page you clicked it from: some fired checkout, some linked to /join (a
 * marketing page, from inside the logged-in dashboard), some linked to
 * /app/settings, one showed a toast first. Two of them never reached checkout
 * at all. The inconsistency was the bug — not the directness.
 *
 * Stripe's own checkout page names the plan, the price and the trial before
 * anyone types a card number, so going straight there doesn't hide anything.
 * Surfaces that want to make the case first — the plan pages, PremiumGate,
 * the PRO teaser — still do, and then call this.
 *
 * Checkout opens in a NEW TAB so nobody loses the page they were on. That
 * needs care: window.open called after the mutation resolves is what popup
 * blockers kill, so the tab is opened synchronously during the click and
 * pointed at the URL when it arrives — see lib/openCheckoutTab.ts.
 *
 * PRO takes an interval again as of 2026-11-25: $110/yr (7-day trial) or
 * $10.99/mo (no trial). It defaults to "year" everywhere, so a CTA that
 * doesn't offer the choice still sends people to the annual plan. Basic is
 * still annual-only and ignores the interval entirely.
 */
import { useRef } from "react";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";
import { openPendingTab, type PendingTab } from "@/lib/openCheckoutTab";

/**
 * "enterprise" is its own audience because an enterprise account that isn't
 * subscribed must not be sold Client Premium. Before 2026-12-03 every gate in
 * the client dashboard passed "client", and the enterprise Browse Artists view
 * reuses those gates — which would have charged a competition $65/mo for the
 * wrong product. Enterprise has its own subscription checkout; use it.
 */
export type UpgradeAudience = "artist" | "client" | "enterprise";

/**
 * Which subscription a non-subscribing viewer should be offered, from their
 * planTier. Every enterprise tier — enterprise_on_demand and
 * enterprise_job_unlock, the two that can still hit a gate — belongs to
 * Enterprise, not Client Premium.
 *
 * One function rather than a startsWith() at each gate: the two call sites
 * that need this also print a price next to the button, and a gate that sells
 * the wrong plan is a charge for the wrong product.
 */
export function audienceForPlanTier(planTier: string | null | undefined): HiringAudience {
  return planTier?.startsWith("enterprise_") ? "enterprise" : "client";
}

/** The hiring side of the marketplace. A planTier never resolves to "artist",
 *  so narrowing here lets the price lookup below be exhaustive. */
export type HiringAudience = Exclude<UpgradeAudience, "artist">;

/** List price shown beside a gate, per docs/pricing-copy-source-of-truth.html.
 *  OG clients' 50% code is applied at checkout, so these stay list prices. */
export const UPGRADE_MONTHLY_LIST_PRICE: Record<HiringAudience, string> = {
  client: "$65/mo",
  enterprise: "$500/mo",
};

export interface UpgradeRequest {
  audience: UpgradeAudience;
  /** Artist only. Defaults to "pro"; "basic" is the $30/yr apply-only unlock. */
  tier?: "basic" | "pro";
  /**
   * Billing interval, defaulting to the annual plan on both sides.
   * Client Premium is $65/mo or $650/yr. Artist PRO is $110/yr or $10.99/mo —
   * ignored for Basic, which is annual-only.
   */
  interval?: "month" | "year";
  /** Where Stripe returns them. Defaults to the page they left. */
  returnPath?: string;
  /** Client only: ties the subscription back to the job they were unlocking. */
  jobId?: number;
}

export function useUpgrade() {
  // Holds the tab opened during the click until the session URL arrives.
  const pending = useRef<PendingTab | null>(null);

  const onError = (err: { message: string }) => {
    pending.current?.cancel();
    pending.current = null;
    toast.error("Couldn't open checkout", { description: err.message });
  };

  const goTo = (url?: string | null) => {
    const tab = pending.current;
    pending.current = null;
    if (url) { tab ? tab.go(url) : (window.location.href = url); return; }
    tab?.cancel();
    toast.error("Couldn't open checkout", {
      description: "Please try again, or email contact@artswrk.com.",
    });
  };

  const clientCheckout = trpc.clientJobs.createSubscriptionCheckout.useMutation({
    onSuccess: (d) => goTo(d.url),
    onError,
  });
  const artistProCheckout = trpc.artistSubscription.createProCheckout.useMutation({
    onSuccess: (d) => goTo(d.url),
    onError,
  });
  const artistBasicCheckout = trpc.artistSubscription.createBasicCheckout.useMutation({
    onSuccess: (d) => goTo(d.url),
    onError,
  });

  // Enterprise subscription. Defaults to monthly like the client plan; the
  // procedure refuses anyone who isn't an enterprise account or is already
  // actively subscribed, so a mis-aimed caller fails loudly rather than
  // starting the wrong checkout.
  const enterpriseCheckout = trpc.enterprise.checkoutSubscription.useMutation({
    onSuccess: (d) => goTo(d.url),
    onError,
  });

  const busy = clientCheckout.isPending
    || artistProCheckout.isPending
    || artistBasicCheckout.isPending
    || enterpriseCheckout.isPending;

  const start = (req: UpgradeRequest) => {
    if (busy) return;
    // Synchronously, before any await — this is the only moment the browser
    // will let us open a tab.
    pending.current = openPendingTab();
    const origin = window.location.origin;
    if (req.audience === "artist") {
      const returnPath = req.returnPath ?? window.location.pathname + window.location.search;
      if (req.tier === "basic") artistBasicCheckout.mutate({ origin, returnPath });
      else artistProCheckout.mutate({ origin, returnPath, interval: req.interval ?? "year" });
    } else if (req.audience === "enterprise") {
      enterpriseCheckout.mutate({ origin, interval: req.interval ?? "month" });
    } else {
      clientCheckout.mutate({
        origin,
        interval: req.interval ?? "month",
        jobId: req.jobId,
        returnPath: req.returnPath ?? window.location.pathname,
      });
    }
  };

  return { start, pending: busy };
}
