/*
 * MARKETING EMAIL SIGN-UP (/email-signup)
 * Double opt-in. The consent box starts unticked and stays separate from any
 * terms, with the privacy policy beside it: Brevo reviews this page as proof.
 */
import { useState } from "react";
import { MailCheck } from "lucide-react";
import { CONFIRM_TTL_DAYS, CONSENT_TEXT, type ConsentRole } from "@shared/emailConsent";
import Navbar from "@/components/Navbar";
import Turnstile from "@/components/Turnstile";
import { trpc } from "@/lib/trpc";

const ROLES: { value: ConsentRole; label: string }[] = [
  { value: "artist", label: "Dancer or artist" },
  { value: "studio_or_company", label: "Studio or company" },
];
const INPUT = "w-full px-4 py-3 rounded-xl border border-gray-200 text-base sm:text-sm focus:outline-none focus:border-[#111] transition-all";
const LABEL = "block text-xs font-semibold text-gray-600 mb-1.5";

export default function EmailSignup() {
  const [firstName, setFirstName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ConsentRole | "">("");
  const [consent, setConsent] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  const config = trpc.emailConsent.config.useQuery(undefined, { staleTime: Infinity });
  const signup = trpc.emailConsent.signup.useMutation({
    onError: (err) => {
      setError(err.data?.code === "BAD_REQUEST" && err.message.startsWith("[")
        ? "Please check your name and email address."
        : err.message || "Something went wrong. Please try again.");
      setCaptchaToken("");
      setAttempt((n) => n + 1);
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!role) return setError("Tell us if you're an artist or a studio.");
    if (!consent) return setError("Tick the box to agree to marketing emails.");
    if (!captchaToken) return setError("Please complete the security check.");
    signup.mutate({ firstName, email, role, consent, captchaToken });
  }

  const accent = role === "artist" ? "artist-grad-bg" : "hirer-grad-bg";
  const siteKey = config.data?.siteKey;

  return (
    <div className="min-h-screen bg-[#fafafa] flex flex-col items-center px-4 pt-28 pb-12">
      <Navbar />
      <main className="w-full max-w-md bg-white rounded-2xl border border-gray-100 shadow-sm p-6 sm:p-8">
        {signup.isSuccess ? (
          <div className="text-center py-4" role="status">
            <MailCheck size={36} className="mx-auto mb-4 text-[#111]" aria-hidden />
            <h1 className="text-2xl font-black text-[#111] mb-2">Check your inbox</h1>
            <p className="text-gray-600 text-sm leading-relaxed">
              We sent a link to <span className="font-semibold text-[#111] break-all">{email.trim()}</span>.
              Click it to confirm. You won't get marketing emails until you do.
            </p>
            <p className="text-xs text-gray-500 mt-5">
              The link works for {CONFIRM_TTL_DAYS} days. If it isn't there, check your spam folder.
            </p>
          </div>
        ) : (
          <>
            <h1 className="text-2xl font-black text-[#111] mb-1">Get Artswrk news</h1>
            <p className="text-gray-600 text-sm mb-7">Jobs, workshops and events for dancers, teachers and studios.</p>

            <form onSubmit={submit} className="space-y-5">
              <div>
                <label htmlFor="firstName" className={LABEL}>First name</label>
                <input id="firstName" className={INPUT} autoComplete="given-name" required maxLength={100}
                  value={firstName} onChange={(e) => setFirstName(e.target.value)} />
              </div>
              <div>
                <label htmlFor="email" className={LABEL}>Email</label>
                <input id="email" type="email" className={INPUT} autoComplete="email" required maxLength={320}
                  value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>
              <fieldset>
                <legend className={LABEL}>I'm a</legend>
                <div className="grid grid-cols-2 gap-2">
                  {ROLES.map((r) => (
                    <label key={r.value}
                      className={`flex items-center justify-center text-center px-2 py-3 rounded-xl border text-sm font-semibold cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-offset-1 focus-within:ring-[#111] ${
                        role === r.value ? "border-[#111] bg-[#111] text-white" : "border-gray-200 text-gray-700 hover:border-gray-400"}`}>
                      <input type="radio" name="role" value={r.value} className="sr-only"
                        checked={role === r.value} onChange={() => setRole(r.value)} />
                      {r.label}
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="flex items-start gap-3">
                <input id="consent" type="checkbox" required checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 accent-[#111] cursor-pointer" />
                <p className="text-sm text-[#111] leading-relaxed">
                  <label htmlFor="consent" className="cursor-pointer">{CONSENT_TEXT}</label>{" "}
                  Read our{" "}
                  <a href="/privacy-policy" target="_blank" rel="noopener" className="font-semibold underline underline-offset-2">
                    Privacy Policy
                  </a>.
                </p>
              </div>

              {siteKey && <Turnstile key={attempt} siteKey={siteKey} onToken={setCaptchaToken} />}
              {(config.isError || (config.data && !siteKey)) && (
                <p role="alert" className="text-sm text-gray-700 bg-gray-50 px-3 py-2 rounded-lg">
                  Sign-ups aren't available right now. Please try again later.
                </p>
              )}
              {error && <p role="alert" className="text-sm text-red-600 bg-red-50 px-3 py-2 rounded-lg">{error}</p>}

              <button type="submit" disabled={signup.isPending || !siteKey}
                className={`w-full py-3.5 rounded-xl text-sm font-bold text-white ${accent} hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed`}>
                {signup.isPending ? "Signing up…" : "Sign me up"}
              </button>
              <p className="text-xs text-gray-500 text-center">You can unsubscribe at any time.</p>
            </form>
          </>
        )}
      </main>
    </div>
  );
}
