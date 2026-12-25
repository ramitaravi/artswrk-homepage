/** Public marketing email sign-up. Logic and env notes: server/emailConsent.ts */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { CONSENT_ROLES } from "@shared/emailConsent";
import { publicProcedure, router } from "../_core/trpc";
import { clientInfo, confirmSignup, startSignup, turnstileConfig } from "../emailConsent";

export const emailConsentRouter = router({
  /** Site key is public by design. Null = sign-ups are off. */
  config: publicProcedure.query(() => {
    const { siteKey, ready } = turnstileConfig();
    return { siteKey: ready ? siteKey : null };
  }),

  signup: publicProcedure
    .input(z.object({
      firstName: z.string().trim().min(1).max(100),
      email: z.string().trim().email().max(320),
      role: z.enum(CONSENT_ROLES),
      /** Must be exactly true — an absent or false tick is refused here, not just in the browser. */
      consent: z.literal(true),
      captchaToken: z.string().min(1).max(4096),
    }))
    .mutation(async ({ input, ctx }) => {
      const result = await startSignup({ ...input, ...clientInfo(ctx.req) });
      if (result === "captcha_failed")
        throw new TRPCError({ code: "BAD_REQUEST", message: "We couldn't verify you're human. Please try again." });
      if (result === "rate_limited")
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many sign-ups from this connection. Please try again in an hour." });
      if (result === "email_failed")
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "We couldn't send your confirmation email. Please try again." });
      return { ok: true as const };
    }),

  confirm: publicProcedure
    .input(z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }))
    .mutation(async ({ input, ctx }) => ({ status: await confirmSignup(input.token, clientInfo(ctx.req)) })),
});
