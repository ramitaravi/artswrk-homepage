/**
 * What an artist actually pays for in Stripe (Artist PRO / Basic).
 *
 * Looks in three places, because missing a subscription means a wrongly
 * allowed downgrade (the 12 Nov 2026 lesson):
 *   1. the subscription ID stored on the user (stripeSubscriptionId, or the
 *      legacy artistStripeProductId, which holds a sub_ ID)
 *   2. the user's stored stripeCustomerId
 *   3. every Stripe customer with the user's email
 * Any Stripe error other than "subscription not found" makes the result
 * unchecked, and unchecked blocks downgrades (see checkPlanChange).
 */
import type { ArtistPlan } from "./guards";

export type StripePlan = { checked: boolean; plan: ArtistPlan | null; subs: string[] };

const LIVE = new Set(["active", "trialing", "past_due"]);

export async function stripeArtistPlan(u: { email: string | null; stripeCustomerId: string | null; stripeSubscriptionId?: string | null; artistStripeProductId?: string | null }): Promise<StripePlan> {
  try {
    const { getStripe } = await import("../stripe");
    const { STRIPE_PRODUCTS } = await import("../stripe-products");
    const stripe = getStripe();
    const planOf = (product: string | undefined): ArtistPlan | null =>
      product === STRIPE_PRODUCTS.ARTIST_PRO.productId ? "pro" : product === STRIPE_PRODUCTS.ARTIST_BASIC.productId ? "basic" : null;

    let plan: ArtistPlan | null = null;
    const subs: string[] = [];
    const seen = new Set<string>();
    const consider = (s: any) => {
      if (seen.has(s.id) || !LIVE.has(s.status)) return;
      seen.add(s.id);
      for (const item of s.items?.data ?? []) {
        const product = typeof item.price?.product === "string" ? item.price.product : item.price?.product?.id;
        const p = planOf(product);
        if (!p) continue;
        subs.push(`${s.id} (${p}, ${s.status})`);
        if (plan !== "pro") plan = p;
      }
    };

    for (const id of new Set([u.stripeSubscriptionId, u.artistStripeProductId].filter((v): v is string => !!v && v.startsWith("sub_")))) {
      try {
        consider(await stripe.subscriptions.retrieve(id));
      } catch (e: any) {
        if (e?.code !== "resource_missing" && e?.statusCode !== 404) throw e;
      }
    }

    const customers = new Set<string>();
    if (u.stripeCustomerId) customers.add(u.stripeCustomerId);
    if (u.email) for (const c of (await stripe.customers.list({ email: u.email, limit: 20 })).data) customers.add(c.id);
    for (const id of customers) {
      for (const s of (await stripe.subscriptions.list({ customer: id, status: "all", limit: 50 })).data) consider(s);
    }
    return { checked: true, plan, subs };
  } catch (e: any) {
    console.error("[Connector] Stripe check failed:", e?.message);
    return { checked: false, plan: null, subs: [] };
  }
}
