/*
 * CONFIRM MARKETING EMAILS (/email-signup/confirm?token=…)
 * Opening the link does nothing by itself. Email scanners open every link, so
 * only pressing the button counts as consent.
 */
import { useState } from "react";
import { EMAIL_SIGNUP_PATH } from "@shared/emailConsent";
import Navbar from "@/components/Navbar";
import { trpc } from "@/lib/trpc";

export default function EmailSignupConfirm() {
  const [token] = useState(() => new URLSearchParams(window.location.search).get("token") ?? "");
  const wellFormed = /^[a-f0-9]{64}$/.test(token);
  const confirm = trpc.emailConsent.confirm.useMutation();
  const status = wellFormed ? confirm.data?.status : "invalid";

  const [title, body] =
    status === "confirmed" ? ["You're on the list", "Thanks for confirming. You'll get Artswrk news about jobs, workshops and events. You can unsubscribe at any time."]
    : status === "used" ? ["This link was already used", "Your email address has already been confirmed, so there's nothing else to do."]
    : status === "invalid" ? ["This link doesn't work", "It may have expired or been cut short. Sign up again and we'll send a new one."]
    : ["Confirm your Artswrk emails", "Press the button to get marketing emails from Artswrk, including jobs, workshops and events."];

  return (
    <div className="min-h-screen bg-[#fafafa] flex flex-col items-center px-4 pt-28 pb-12">
      <Navbar />
      <main className="w-full max-w-md bg-white rounded-2xl border border-gray-100 shadow-sm p-6 sm:p-8 text-center">
        <div aria-live="polite">
          <h1 className="text-2xl font-black text-[#111] mb-2">{title}</h1>
          <p className="text-gray-600 text-sm leading-relaxed">{body}</p>
        </div>
        {!status && (
          <button type="button" onClick={() => confirm.mutate({ token })} disabled={confirm.isPending}
            className="mt-6 w-full py-3.5 rounded-xl text-sm font-bold text-white hirer-grad-bg hover:opacity-90 transition-opacity disabled:opacity-50">
            {confirm.isPending ? "Confirming…" : "Confirm"}
          </button>
        )}
        {confirm.isError && (
          <p role="alert" className="mt-4 text-sm text-red-600">Something went wrong. Please try again.</p>
        )}
        {status === "invalid" && (
          <a href={EMAIL_SIGNUP_PATH} className="mt-6 inline-block text-sm font-semibold underline underline-offset-2 text-[#111]">Sign up again</a>
        )}
      </main>
    </div>
  );
}
