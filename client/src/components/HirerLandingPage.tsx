/**
 * Shared layout for hirer-side landing pages (Dance Studios, Music Schools, …).
 *
 * Visual system copied from pages/DanceCompetitions.tsx, the reference design:
 * left-aligned hero with the post-a-job card beside it, name ticker, an
 * accordion list of roles next to a photo, "How it WRKs" with an illustrative
 * dashboard, two-column FAQs, hirer-gradient CTA, shared footer.
 *
 * The difference from Competitions is the form: studios and schools self-serve
 * through StudioJobWizard, while competitions send an enterprise inquiry.
 */
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { StudioJobWizard } from "@/components/StudioJobWizard";

export interface HirerRole {
  emoji: string;
  label: string;
  desc: string;
}

export interface HirerFaq {
  q: string;
  a: string;
}

export interface HirerLandingConfig {
  /** Small gradient label above the headline, e.g. "For Dance Studios". */
  eyebrow: string;
  /** Headline before the gradient "Artswrk", e.g. "Hire Dance Teachers on". */
  headline: string;
  subhead: string;
  /** Post-a-job card. */
  formTitle: string;
  businessType: string;
  /** Ticker of hirers. */
  tickerLabel: string;
  tickerNames: string[];
  /** Role list. */
  rolesHeading: string;
  roles: HirerRole[];
  /** Photo beside the role list. Without one, a stats panel shows instead. */
  rolesImage?: { src: string; alt: string };
  /** "How it WRKs" — illustrative dashboard (sample data, never live). */
  howEyebrow: string;
  boardOrg: string;
  boardJobs: string[];
  boardRole: string;
  faqs: HirerFaq[];
  ctaHeading: string;
  ctaSub: string;
}

const STEPS = [
  { n: "01", title: "Post a job in minutes", desc: "Describe what you need. We build the listing and send it to 6,000+ vetted artists." },
  { n: "02", title: "Review and book", desc: "Compare applicants, message them and book on one simple screen. No more emails or Facebook groups." },
  { n: "03", title: "Pay artists online", desc: "Send a digital payment link, or run it through your regular payroll. We take care of the rest." },
];

const STATS = [
  { value: "6,000+", label: "Vetted artists ready to work" },
  { value: "3", label: "Average applicants within 24 hours" },
  { value: "Free", label: "To post unlimited jobs" },
];

// Sample rows for the decorative dashboard. Same gradient set as Competitions.
const JOB_GRADS = [
  "linear-gradient(150deg,#4A90E2 0%,#0B3C7A 100%)",
  "linear-gradient(150deg,#B06CF0 0%,#EF5E95 100%)",
  "linear-gradient(150deg,#7AA7F0 0%,#C77DF5 100%)",
  "linear-gradient(150deg,#F278A8 0%,#B06CF0 100%)",
];
const SAMPLE_APPLICANTS = [
  { initials: "JF", name: "James Felton", grad: "linear-gradient(150deg,#EF1187 0%,#FF7171 100%)" },
  { initials: "FC", name: "Faith Coleman", grad: "linear-gradient(150deg,#FFBC5D 0%,#F25722 100%)" },
  { initials: "AC", name: "Alexa Cutrone", grad: "linear-gradient(150deg,#6061F6 0%,#EF5E95 100%)" },
  { initials: "AE", name: "Annie Ellertsen", grad: "linear-gradient(150deg,#4A49CE 0%,#6061F6 100%)" },
  { initials: "SA", name: "Sophie Ackerman", grad: "linear-gradient(150deg,#F278A8 0%,#FBAD6D 100%)" },
];

function FaqItem({ q, a }: HirerFaq) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-[#0E0E17]/10 pt-2 last:border-0">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex w-full cursor-pointer items-center justify-between gap-6 py-[18px] text-left"
      >
        <span className="text-base font-bold tracking-[-0.01em] text-[#0E0E17] md:text-[19px]">{q}</span>
        <ChevronDown
          size={22}
          strokeWidth={2}
          className={`flex-none text-[#0E0E17] transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {open && <p className="pb-6 text-base leading-relaxed text-[#6E7690]">{a}</p>}
    </div>
  );
}

function initialsOf(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("");
}

export default function HirerLandingPage({ config: c }: { config: HirerLandingConfig }) {
  const [activeRole, setActiveRole] = useState(0);

  return (
    <div className="bg-white min-h-screen font-[Poppins,sans-serif]">
      <Navbar />

      {/* ── Hero — pitch + post-a-job card ─────────────────────────────── */}
      <section id="top" className="px-5 pt-28 pb-20 lg:px-10">
        <div className="mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-2">
          <div>
            <p className="mb-4 text-sm font-semibold uppercase tracking-[0.12em] hirer-grad-text">{c.eyebrow}</p>
            <h1 className="mb-7 text-4xl font-black leading-[1.12] text-[#111] md:text-5xl lg:text-6xl">
              {c.headline} <span className="hirer-grad-text">Artswrk</span>
            </h1>
            <p className="max-w-md text-lg leading-relaxed text-gray-500">{c.subhead}</p>
          </div>

          <div
            id="get-started"
            className="rounded-3xl border border-gray-100 bg-white p-7 md:p-8"
            style={{ boxShadow: "0 20px 45px rgba(15,23,42,0.10)" }}
          >
            <p className="mb-1.5 text-xs font-bold uppercase tracking-[0.12em] text-[#F25722]">Free to post</p>
            <h2 className="mb-6 text-xl font-black text-[#111]">{c.formTitle}</h2>
            <StudioJobWizard heading="" subheading="" businessType={c.businessType} bare />
          </div>
        </div>
      </section>

      {/* ── Ticker ──────────────────────────────────────────────────────── */}
      <section className="pt-14 md:pt-24">
        <p className="m-0 text-center text-[17px] font-medium text-gray-500">{c.tickerLabel}</p>
        <div className="mt-8 overflow-hidden">
          <div className="hirer-name-marquee flex w-max items-center gap-16 px-6">
            {[false, true].map((dup) => (
              <div key={dup ? "dup" : "main"} className="flex flex-none items-center gap-16" aria-hidden={dup || undefined}>
                {c.tickerNames.map((name) => (
                  <span key={name} className="whitespace-nowrap text-2xl font-black tracking-tight text-gray-300">
                    {name}
                  </span>
                ))}
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ── Roles ───────────────────────────────────────────────────────── */}
      <section id="roles" className="mx-auto max-w-[1200px] px-5 pt-20 lg:px-8 lg:pt-28">
        <div className="grid items-start gap-10 lg:grid-cols-2 lg:gap-20">
          <div>
            <h2 className="text-[28px] font-bold tracking-[-0.02em] text-[#0E0E17] md:text-[38px]">{c.rolesHeading}</h2>
            <div className="mt-8 border-t border-[#0E0E17]/10">
              {c.roles.map((r, i) => {
                const open = activeRole === i;
                return (
                  <button
                    key={r.label}
                    onClick={() => setActiveRole(i)}
                    aria-expanded={open}
                    className="w-full cursor-pointer border-b border-[#0E0E17]/10 py-5 text-left"
                  >
                    <div
                      className={`flex items-center gap-2.5 text-lg font-bold tracking-[-0.01em] transition-colors md:text-[22px] ${
                        open ? "text-[#0E0E17]" : "text-[#9AA0AE]"
                      }`}
                    >
                      <span className="flex-none">{r.emoji}</span>
                      <span>{r.label}</span>
                    </div>
                    {open && <div className="mt-2.5 text-base leading-relaxed text-[#6E7690]">{r.desc}</div>}
                  </button>
                );
              })}
            </div>
          </div>

          {c.rolesImage ? (
            <div
              className="relative w-full overflow-hidden rounded-3xl"
              style={{ aspectRatio: "1 / 1", backgroundImage: "linear-gradient(150deg, #FFE1C2 0%, #FFC2A8 100%)" }}
            >
              <img
                src={c.rolesImage.src}
                alt={c.rolesImage.alt}
                loading="lazy"
                decoding="async"
                className="absolute inset-0 h-full w-full object-cover"
              />
            </div>
          ) : (
            <div className="flex w-full flex-col justify-between gap-8 rounded-3xl p-8 md:p-10 hirer-grad-bg" style={{ aspectRatio: "1 / 1" }}>
              {STATS.map((s) => (
                <div key={s.label}>
                  <div className="text-5xl font-black tracking-[-0.02em] text-white md:text-6xl">{s.value}</div>
                  <div className="mt-1 text-base font-semibold text-white/90">{s.label}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* ── How it WRKs ─────────────────────────────────────────────────── */}
      <section id="how" className="mx-auto max-w-[1200px] px-5 pt-20 lg:px-8 lg:pt-28">
        <div className="grid items-start gap-9 lg:grid-cols-2 lg:gap-16">
          <div>
            <div className="text-base font-medium text-gray-500">{c.howEyebrow}</div>
            <h2 className="mt-3.5 text-[30px] font-extrabold tracking-[-0.02em] text-[#F25722] md:text-[44px]">How it WRKs</h2>
            <ol className="mt-9 flex flex-col gap-7">
              {STEPS.map((s) => (
                <li key={s.n} className="flex gap-5">
                  <span className="flex h-11 w-11 flex-none items-center justify-center rounded-full text-sm font-extrabold text-white hirer-grad-bg">
                    {s.n}
                  </span>
                  <div>
                    <div className="text-lg font-bold text-[#0E0E17]">{s.title}</div>
                    <p className="mt-1 text-base leading-relaxed text-[#6E7690]">{s.desc}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>

          {/* Illustration of the hirer dashboard: sample data only, never live. */}
          <div className="overflow-hidden rounded-[20px] bg-white" style={{ border: "1px solid rgba(14,14,23,0.10)" }} aria-hidden="true">
            <div className="flex items-start justify-between gap-4 px-6 pt-6">
              <div>
                <div className="flex h-[72px] w-[72px] items-center justify-center rounded-full text-2xl font-black text-white hirer-grad-bg">
                  {initialsOf(c.boardOrg)}
                </div>
                <div className="mt-3.5 text-xl font-bold text-[#0E0E17]">{c.boardOrg}</div>
              </div>
              <span
                className="whitespace-nowrap rounded-full px-5 py-[11px] text-[13px] font-semibold text-[#0E0E17]"
                style={{ border: "1px solid rgba(14,14,23,0.16)" }}
              >
                + Post Job
              </span>
            </div>
            <div className="flex gap-6 px-6 pt-5" style={{ borderBottom: "1px solid rgba(14,14,23,0.08)" }}>
              <span className="border-b-2 border-[#0E0E17] pb-2.5 text-sm font-bold text-[#0E0E17]">Jobs</span>
              <span className="pb-2.5 text-sm text-[#737373]">Bookings</span>
              <span className="pb-2.5 text-sm text-[#737373]">Artists</span>
            </div>
            <div className="grid gap-4 p-4" style={{ gridTemplateColumns: "1.5fr 1fr" }}>
              <div className="flex flex-col gap-2.5">
                {c.boardJobs.slice(0, 4).map((title, i) => (
                  <div key={title} className="flex items-center gap-3 rounded-xl p-3" style={{ border: "1px solid rgba(14,14,23,0.10)" }}>
                    <div className="h-[38px] w-[38px] flex-none rounded-full" style={{ backgroundImage: JOB_GRADS[i % JOB_GRADS.length] }} />
                    <div className="min-w-0">
                      <div className="text-[13px] font-bold text-[#0E0E17]">{title}</div>
                      <div className="truncate text-xs text-[#737373]">{c.boardOrg}</div>
                    </div>
                  </div>
                ))}
              </div>
              <div className="rounded-xl p-4" style={{ border: "1px solid rgba(14,14,23,0.10)" }}>
                <div className="text-sm font-bold text-[#0E0E17]">Applications</div>
                <div className="mt-3.5 flex flex-col gap-3.5">
                  {SAMPLE_APPLICANTS.map((a) => (
                    <div key={a.initials} className="flex items-center gap-2.5">
                      <div
                        className="flex h-8 w-8 flex-none items-center justify-center rounded-full text-[11px] font-extrabold tracking-[-0.02em] text-white"
                        style={{ backgroundImage: a.grad }}
                      >
                        {a.initials}
                      </div>
                      <div>
                        <div className="text-[12.5px] font-bold text-[#0E0E17]">{a.name}</div>
                        <div className="text-[11.5px] text-[#737373]">{c.boardRole}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ── FAQs ────────────────────────────────────────────────────────── */}
      <section id="faq" className="mx-auto max-w-[1200px] px-5 pt-20 lg:px-8 lg:pt-28">
        <div className="grid items-start gap-9 lg:grid-cols-2 lg:gap-16">
          <div className="flex min-h-full flex-col">
            <p className="text-[15px] font-semibold text-[#F25722]">FAQs</p>
            <h2 className="mt-5 text-[30px] font-bold leading-[1.45] tracking-[-0.02em] text-[#0E0E17] md:text-[44px]">
              Frequently Asked Questions
            </h2>
            <p className="mb-0 mt-auto pt-12 text-base leading-relaxed text-[#525252]">
              Couldn't find the answer you were looking for? Contact us at{" "}
              <a href="mailto:contact@artswrk.com" className="font-semibold text-[#F25722] hover:underline">
                contact@artswrk.com
              </a>
            </p>
          </div>
          <div>
            {c.faqs.map((f) => (
              <FaqItem key={f.q} q={f.q} a={f.a} />
            ))}
          </div>
        </div>
      </section>

      {/* ── CTA Banner ──────────────────────────────────────────────────── */}
      <section className="mx-auto max-w-[1200px] px-5 py-20 lg:px-8 lg:py-28">
        <div className="mx-auto max-w-4xl rounded-[28px] px-6 py-11 text-center md:px-12 md:py-16 hirer-grad-bg">
          <h2 className="text-[28px] font-extrabold tracking-[-0.02em] text-white text-balance md:text-[40px]">{c.ctaHeading}</h2>
          <p className="mx-auto mt-4 max-w-[30em] text-base leading-relaxed text-white/85">{c.ctaSub}</p>
          <a
            href="#get-started"
            className="mt-7 inline-block rounded-full bg-white px-8 py-4 text-[15px] font-bold text-[#F25722] transition-colors hover:bg-gray-50"
          >
            Post a Job — It's Free
          </a>
        </div>
      </section>

      <Footer />

      <style>{`
        @keyframes hirer-name-marquee { 0% { transform: translateX(0); } 100% { transform: translateX(-50%); } }
        .hirer-name-marquee { animation: hirer-name-marquee 42s linear infinite; will-change: transform; }
        .hirer-name-marquee:hover { animation-play-state: paused; }
        @media (prefers-reduced-motion: reduce) { .hirer-name-marquee { animation: none; transform: translateX(0); } }
      `}</style>
    </div>
  );
}
