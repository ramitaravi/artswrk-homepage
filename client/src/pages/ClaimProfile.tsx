/*
 * ARTSWRK — CLAIM YOUR PROFILE   /claim/:token
 *
 * Where the "Your profile is ready" invite lands, for Acrobatic Arts / Tap
 * Roots certified teachers and BDC Faculty. The profile is already built, so
 * the flow is short:
 *
 *   1. "This is you" — their real profile, badge on it. Set a password.
 *   2. Photo — keep the one we used or upload another. Skippable.
 *   3. What you do — roles, pre-picked. Skippable.
 *   4. You're live.
 *
 * Someone already signed in claims with one click. Rate and availability are
 * never asked for or shown here: they stay team-only.
 */
import { useRef, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { ArrowRight, Check, Eye, EyeOff, Loader2, Upload } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import Navbar from "@/components/Navbar";
import { CertBadges } from "@/components/certified/CertifiedUI";
import { certProgramLabel } from "@shared/certified";

// master_artist_types names (what updateOnboarding stores).
const ROLES = [
  "Dance Educator", "Dance Competition Staff", "Acting Coach", "Vocal Coach",
  "Music Teacher", "Photographer", "Videographer", "Side Jobs",
];

function Dots({ step }: { step: number }) {
  return (
    <div className="flex items-center gap-1.5 justify-center mb-6" aria-label={`Step ${step} of 4`}>
      {[1, 2, 3, 4].map((i) => (
        <span key={i} className={`h-1.5 rounded-full transition-all ${i === step ? "w-8 bg-[#111]" : i < step ? "w-4 bg-[#111]/40" : "w-4 bg-gray-200"}`} />
      ))}
    </div>
  );
}

export default function ClaimProfile() {
  const { token } = useParams<{ token: string }>();
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const { data: p, isLoading, error } = trpc.certified.claimPreview.useQuery({ token }, { retry: false });

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [first, setFirst] = useState<string | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoB64, setPhotoB64] = useState<string | null>(null);
  const [roles, setRoles] = useState<string[]>(["Dance Educator"]);
  const fileRef = useRef<HTMLInputElement>(null);

  const register = trpc.signup.register.useMutation();
  const claim = trpc.certified.claim.useMutation();
  const onboarding = trpc.signup.updateOnboarding.useMutation();
  const upload = trpc.signup.uploadProfilePicture.useMutation();

  if (isLoading) return <Shell><div className="flex justify-center py-24 text-gray-400"><Loader2 className="animate-spin" /></div></Shell>;
  if (error || !p) {
    return (
      <Shell>
        <div className="text-center py-16">
          <h1 className="text-2xl font-semibold text-[#111]">This link has expired</h1>
          <p className="text-sm text-gray-500 mt-2">Already claimed it? <Link href="/login" className="underline">Log in</Link>. Otherwise email <a href="mailto:contact@artswrk.com" className="underline">contact@artswrk.com</a> and we’ll send a new one.</p>
        </div>
      </Shell>
    );
  }

  const fName = first ?? p.firstName;
  const lName = last ?? p.lastName;
  const mail = email ?? p.email ?? "";
  const headline = p.licenses.find((l) => l.current) ?? p.licenses[0];
  const town = [p.city, p.state && p.state !== "N/A" ? p.state : null].filter(Boolean).join(", ");
  const shownPhoto = photo ?? p.photo;

  async function afterAccount() {
    await onboarding.mutateAsync({ businessOrIndividual: "Individual", userRole: "Artist", onboardingStep: 1 }).catch(() => null);
    await utils.auth.me.invalidate();
    setStep(2);
  }

  async function submitAccount(e: React.FormEvent) {
    e.preventDefault();
    setErr(""); setBusy(true);
    try {
      await register.mutateAsync({ firstName: fName.trim(), lastName: lName.trim(), email: mail.trim().toLowerCase(), password, claimToken: token });
      await afterAccount();
    } catch (e: any) {
      setErr(/already exists/i.test(e.message) ? "You already have an Artswrk account with this email. Log in to claim your profile." : e.message);
    } finally { setBusy(false); }
  }

  async function claimSignedIn() {
    setErr(""); setBusy(true);
    try { await claim.mutateAsync({ token }); await afterAccount(); }
    catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  }

  async function savePhoto() {
    setBusy(true);
    try {
      if (photoB64) await upload.mutateAsync({ base64: photoB64, contentType: "image/jpeg" });
      setStep(3);
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  }

  async function saveRoles() {
    setBusy(true);
    await onboarding.mutateAsync({ masterArtistTypes: roles, onboardingStep: 3 }).catch(() => null);
    setBusy(false);
    setStep(4);
  }

  function pickFile(f: File) {
    const r = new FileReader();
    r.onload = (ev) => {
      const url = ev.target?.result as string;
      setPhoto(url);
      setPhotoB64(url.split(",")[1] ?? null);
    };
    r.readAsDataURL(f);
  }

  const card = (
    <div className="rounded-3xl border border-gray-200 bg-white overflow-hidden">
      <div className="flex gap-4 p-4">
        <div className="relative flex-shrink-0">
          {shownPhoto
            ? <img src={shownPhoto} alt="" className="w-24 h-28 rounded-2xl object-cover object-top" />
            : <div className="w-24 h-28 rounded-2xl bg-gradient-to-br from-[#FF7171] to-[#EC008C] flex items-center justify-center text-white text-2xl font-semibold">{(fName[0] ?? "") + (lName[0] ?? "")}</div>}
          <div className="absolute -bottom-2 -right-2"><CertBadges items={p.licenses} size={36} max={1} /></div>
        </div>
        <div className="min-w-0 pt-1">
          <p className="text-lg font-semibold text-[#111] leading-tight">{fName} {lName ? `${lName[0]}.` : ""}</p>
          {town && <p className="text-xs text-gray-500 mt-0.5">{town}</p>}
          {headline && <p className="text-sm font-medium text-[#111] mt-2">{certProgramLabel(headline.program)}</p>}
          {p.styles && <p className="text-xs text-gray-500 mt-0.5 line-clamp-2">{p.styles}</p>}
        </div>
      </div>
      {p.bio && <p className="px-4 pb-4 text-sm text-gray-600 line-clamp-3">{p.bio}</p>}
    </div>
  );

  return (
    <Shell>
      <Dots step={step} />
      {step === 1 && (
        <>
          <p className="text-center text-xs font-medium uppercase tracking-wider text-gray-500">{p.issuer} × Artswrk</p>
          <h1 className="text-center text-[28px] font-semibold text-[#111] mt-2">Your profile is ready</h1>
          <p className="text-center text-sm text-gray-500 mt-1 mb-6">Studios can already find you. Looks right? Claim it.</p>
          {card}
          {p.claimed && !user ? (
            <p className="mt-6 text-center text-sm text-gray-600">This profile is already claimed. <Link href={`/login?next=/app`} className="underline font-semibold">Log in</Link></p>
          ) : user ? (
            <div className="mt-6 space-y-2">
              <button type="button" disabled={busy} onClick={claimSignedIn}
                className="w-full h-13 py-3.5 rounded-full bg-[#111] text-white text-[15px] font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
                {busy ? <Loader2 size={16} className="animate-spin" /> : <>Claim my profile <ArrowRight size={16} /></>}
              </button>
              <p className="text-center text-xs text-gray-500">Signed in as {(user as any).email}</p>
            </div>
          ) : (
            <form onSubmit={submitAccount} className="mt-6 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <input value={fName} onChange={(e) => setFirst(e.target.value)} placeholder="First name" required aria-label="First name"
                  className="h-12 px-4 rounded-2xl border border-gray-200 text-sm focus:outline-none focus:border-[#111]" />
                <input value={lName} onChange={(e) => setLast(e.target.value)} placeholder="Last name" required aria-label="Last name"
                  className="h-12 px-4 rounded-2xl border border-gray-200 text-sm focus:outline-none focus:border-[#111]" />
              </div>
              <input type="email" value={mail} onChange={(e) => setEmail(e.target.value)} placeholder="Email" required aria-label="Email"
                className="w-full h-12 px-4 rounded-2xl border border-gray-200 text-sm focus:outline-none focus:border-[#111]" />
              <div className="relative">
                <input type={show ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Create a password" required minLength={8} aria-label="Password"
                  className="w-full h-12 px-4 pr-11 rounded-2xl border border-gray-200 text-sm focus:outline-none focus:border-[#111]" />
                <button type="button" onClick={() => setShow(!show)} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" aria-label={show ? "Hide password" : "Show password"}>
                  {show ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              {err && <p className="text-sm text-red-600">{err}</p>}
              <button type="submit" disabled={busy}
                className="w-full py-3.5 rounded-full bg-[#111] text-white text-[15px] font-semibold flex items-center justify-center gap-2 disabled:opacity-60">
                {busy ? <Loader2 size={16} className="animate-spin" /> : <>Claim my profile <ArrowRight size={16} /></>}
              </button>
              <p className="text-center text-sm text-gray-500">Already on Artswrk? <Link href={`/login?next=${encodeURIComponent(`/claim/${token}`)}`} className="underline font-semibold text-[#111]">Log in</Link></p>
              <p className="text-center text-xs text-gray-400">Not you? Email contact@artswrk.com and we’ll remove it.</p>
            </form>
          )}
          {user && err && <p className="mt-3 text-sm text-red-600 text-center">{err}</p>}
        </>
      )}

      {step === 2 && (
        <>
          <h1 className="text-center text-[28px] font-semibold text-[#111]">Your photo</h1>
          <p className="text-center text-sm text-gray-500 mt-1 mb-6">{p.photo ? "We used your headshot. Keep it or pick another." : "Profiles with a photo get booked more."}</p>
          <div className="flex justify-center">
            <button type="button" onClick={() => fileRef.current?.click()} className="relative">
              {shownPhoto
                ? <img src={shownPhoto} alt="" className="w-40 h-48 rounded-3xl object-cover object-top" />
                : <div className="w-40 h-48 rounded-3xl border-2 border-dashed border-gray-300 flex flex-col items-center justify-center text-gray-500 text-sm"><Upload size={20} className="mb-2" />Add a photo</div>}
            </button>
          </div>
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => e.target.files?.[0] && pickFile(e.target.files[0])} />
          <div className="mt-6 space-y-2">
            <button type="button" disabled={busy} onClick={savePhoto}
              className="w-full py-3.5 rounded-full bg-[#111] text-white text-[15px] font-semibold disabled:opacity-60">
              {busy ? <Loader2 size={16} className="animate-spin mx-auto" /> : photoB64 ? "Use this photo" : shownPhoto ? "Keep this photo" : "Continue"}
            </button>
            {shownPhoto && <button type="button" onClick={() => fileRef.current?.click()} className="w-full py-3 text-sm font-semibold text-[#111]">Choose another</button>}
            {!shownPhoto && <button type="button" onClick={() => setStep(3)} className="w-full py-3 text-sm text-gray-500">Skip for now</button>}
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <h1 className="text-center text-[28px] font-semibold text-[#111]">What do you do?</h1>
          <p className="text-center text-sm text-gray-500 mt-1 mb-6">Pick all that fit. You’ll get jobs that match.</p>
          <div className="flex flex-wrap justify-center gap-2">
            {ROLES.map((r) => {
              const on = roles.includes(r);
              return (
                <button key={r} type="button" aria-pressed={on} onClick={() => setRoles(on ? roles.filter((x) => x !== r) : [...roles, r])}
                  className={`h-11 px-4 rounded-full border text-sm font-medium flex items-center gap-1.5 ${on ? "bg-[#111] text-white border-[#111]" : "bg-white text-[#111] border-gray-300"}`}>
                  {on && <Check size={14} />}{r}
                </button>
              );
            })}
          </div>
          <button type="button" disabled={busy || !roles.length} onClick={saveRoles}
            className="mt-8 w-full py-3.5 rounded-full bg-[#111] text-white text-[15px] font-semibold disabled:opacity-60">
            {busy ? <Loader2 size={16} className="animate-spin mx-auto" /> : "Continue"}
          </button>
          <button type="button" onClick={() => setStep(4)} className="w-full py-3 text-sm text-gray-500">Skip for now</button>
        </>
      )}

      {step === 4 && (
        <>
          <div className="mx-auto w-14 h-14 rounded-full bg-green-50 text-green-600 flex items-center justify-center mb-4"><Check size={26} /></div>
          <h1 className="text-center text-[28px] font-semibold text-[#111]">You’re live</h1>
          <p className="text-center text-sm text-gray-500 mt-1 mb-6">Your {headline ? certProgramLabel(headline.program) : ""} badge is on your profile. Studios can invite you to jobs.</p>
          {card}
          <div className="mt-6 space-y-2">
            <button type="button" onClick={() => navigate("/jobs")} className="w-full py-3.5 rounded-full bg-[#111] text-white text-[15px] font-semibold">See jobs near me</button>
            <button type="button" onClick={() => navigate("/app/profile")} className="w-full py-3 text-sm font-semibold text-[#111]">Edit my profile</button>
          </div>
        </>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-[#f7f7f8] flex flex-col items-center px-4 pt-28 pb-12" style={{ fontFamily: "Poppins, sans-serif" }}>
      <Navbar />
      <div className="w-full max-w-md">{children}</div>
    </div>
  );
}
