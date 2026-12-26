/**
 * ARTIST DASHBOARD
 * Matches the live Artswrk Bubble dashboard design at /version-830zu/dashboard-2
 * Sidebar: Dashboard, Jobs, Bookings, Payments, Messages, Profile, PRO Features
 * Main: Greeting, Affiliations, Tasks, Profile Boost, PRO Jobs, Jobs for You
 */

import { useState, useEffect, useRef, useMemo } from "react";
import BookingSelfServe, { BookingHistory } from "@/components/BookingSelfServe";
import { bookingRateLabel } from "@shared/bookingRates";
import { jobPath } from "@shared/jobUrl";
import RichText from "@/components/RichText";
import { useLocation, useSearch } from "wouter";
import ArtistProfilePage from "./artist/ArtistProfilePage";
import ArtistSettings from "./artist/ArtistSettings";
import Benefits from "./dashboard/Benefits";
import { PeriodSubmitModal } from "./dashboard/Bookings";
import { artistBookingTasks, artistBookingTotal, artistTaskHref, expandWeeklyBookingRows, formatHours, isHourlyRateBooking, maxInvoiceHours, needsArtistAction, sortArtistBookings } from "@/lib/weeklyBookings";
import { formatJobCardDate } from "@/lib/jobDates";
import MessagesPage from "./dashboard/Messages";
import {
  Briefcase,
  Calendar,
  CreditCard,
  MessageSquare,
  Star,
  Building2,
  Gift,
  Settings,
  MapPin,
  Clock,
  ChevronRight,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  ArrowRight,
  ArrowLeft,
  Sparkles,
  UserCheck,
  Banknote,
  Upload,
  Loader2,
  Plus,
  Trash2,
  FileText,
  DollarSign,
  Paperclip,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { useUpgrade } from "@/lib/useUpgrade";
import { formatLocation, getJobTitle } from "@/lib/utils";
import { toProJobUrl } from "./ProJobDetail";
import BrandLogo from "@/components/BrandLogo";
import { competitionTopUp, spreadByCompany } from "@shared/artistFeed";
import { processingFeeFor, bookingMoney } from "@shared/bookingRates";

// ─── Placeholder data (to be replaced with real API data) ─────────────────────

const AFFILIATIONS = [
  "CLI Conservatory",
  "University of Arizona",
  "Rutgers Mason Gross",
  "Drexel University",
  "We Are Queens",
  "Clemson University",
  "So You Think You Can Dance",
  "Acrobatic Arts",
  "Hubbard Street",
  "Rider University",
  "University of Wisconsin Madison",
];

// (Sidebar removed — DashboardLayout now handles navigation)

// ─── Studio Logo Avatar ───────────────────────────────────────────────────────

function StudioAvatar({ name, logo, size = "md" }: { name: string; logo?: string | null; size?: "sm" | "md" | "lg" }) {
  const [imgError, setImgError] = useState(false);
  const sizeClass = size === "sm" ? "w-8 h-8 text-xs" : size === "lg" ? "w-14 h-14 text-lg" : "w-10 h-10 text-sm";
  const initials = name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();

  if (logo && !imgError) {
    return (
      <img
        src={logo.startsWith("//") ? `https:${logo}` : logo}
        alt={name}
        className={`${sizeClass} rounded-full object-cover flex-shrink-0 border border-gray-100`}
        onError={() => setImgError(true)}
      />
    );
  }

  return (
    <div className={`${sizeClass} rounded-full flex-shrink-0 flex items-center justify-center font-semibold text-white artist-grad-bg`}>
      {initials}
    </div>
  );
}

// ─── Dashboard Tab ────────────────────────────────────────────────────────────

function postedAgo(date: Date | string | null): string {
  if (!date) return "";
  const ms = Date.now() - new Date(date).getTime();
  const mins = Math.floor(ms / 60000);
  // Synced rows can carry a future createdAt (legacy ET wall-clock read as UTC);
  // never render a negative "ago".
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min${mins !== 1 ? "s" : ""} ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs !== 1 ? "s" : ""} ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} day${days !== 1 ? "s" : ""} ago`;
  const mos = Math.floor(days / 30);
  if (mos < 12) return `${mos} month${mos !== 1 ? "s" : ""} ago`;
  return `${Math.floor(mos / 12)} year${Math.floor(mos / 12) !== 1 ? "s" : ""} ago`;
}


function formatRate(job: any): string {
  if (job.openRate) return "Open rate";
  // Rates are unified: the client rate is what the artist earns (no commission).
  const rate = job.clientHourlyRate ?? job.artistHourlyRate;
  if (rate) return `$${Number(rate).toFixed(2)}/hr`;
  return "";
}

function DashboardTab({ user }: { user: any }) {
  const [, navigate] = useLocation();
  const firstName = user?.firstName || user?.name?.split(" ")[0] || "there";
  const isPro = !!(user?.artswrkPro);
  const [tasksOpen, setTasksOpen] = useState(true);

  const { data: msgStats } = trpc.messages.myStats.useQuery();
  const unreadMessages = msgStats?.unreadMessages ?? 0;

  const { data: benefitsData } = trpc.benefits.list.useQuery({ audienceType: "Artist" });
  const benefitsCount = benefitsData?.benefits?.length ?? 0;

  // Tasks come from the same rows as the Bookings tab, so weekly classes show
  // up too. (This used to pick one booking whose start was in the future — a
  // weekly booking's start is its first class, so none of its weeks appeared.)
  const { rows: bookingRows } = useArtistBookingRows();
  const { hoursDue } = artistBookingTasks(bookingRows);

  const { data: connectStatus, isLoading: connectStatusLoading } = trpc.artistDashboard.stripeConnectStatus.useQuery();
  // Without a payout account they cannot invoice anyone — that belongs with the
  // other things blocking them, not only in the Payouts card further down.
  const needsPayout = !connectStatusLoading && !connectStatus?.connected;
  const taskCount = unreadMessages + hoursDue.length + (needsPayout ? 1 : 0);
  const connectStripe = trpc.artistDashboard.createStripeConnectUrl.useMutation({
    onSuccess: ({ url }) => { window.location.href = url; },
  });
  const manageStripe = trpc.artistDashboard.stripeLoginLink.useMutation({
    onSuccess: ({ url }) => { window.open(url, "_blank"); },
    onError: () => window.open("https://dashboard.stripe.com/", "_blank"),
  });

  const { data: jobsFeed, isLoading: feedLoading } = trpc.artistDashboard.getJobsFeed.useQuery(
    // Local to the artist's saved profile location — not the browser's, which
    // is wrong for Run As and for anyone away from home.
    { limit: 20, offset: 0, local: true },
    { enabled: true }
  );
  const { data: proJobs, isLoading: proLoading } = trpc.artistDashboard.getProJobsFeed.useQuery({ limit: 100, offset: 0 });
  const { data: myApplications } = trpc.jobs.myApplications.useQuery({ limit: 100 });
  const appliedJobIds = new Set((myApplications as any[] ?? []).map((a: any) => a.jobId).filter(Boolean));
  const { data: proApplications } = trpc.artistDashboard.getProApplications.useQuery();
  const appliedProJobIds = new Set((proApplications as any[] ?? []).map((a: any) => a.premiumJobId).filter(Boolean));

  const nearbyJobs = jobsFeed ?? [];
  // One job per brand first, so the row isn't five dates from one company.
  const featuredProJobs = spreadByCompany(proJobs ?? []).slice(0, 10);
  // Few or no local jobs: top the feed up with dance competitions.
  const competitionJobs = feedLoading
    ? []
    : competitionTopUp(proJobs ?? [], nearbyJobs.length, new Set(featuredProJobs.map((j) => j.id)));

  return (
    <div className="flex flex-col lg:flex-row gap-6 items-start">

      {/* ── Left column: profile + tasks ──────────────────────────────── */}
      <div className="w-full lg:w-72 lg:flex-shrink-0 space-y-4">

        {/* Profile card */}
        <div className="bg-white rounded-2xl border border-gray-100 p-5">
          <div className="flex items-center gap-4 lg:flex-col lg:items-center lg:text-center">
            {user?.profilePicture ? (
              <img src={user.profilePicture.startsWith("//") ? `https:${user.profilePicture}` : user.profilePicture} alt={user.name} className="w-16 h-16 lg:w-20 lg:h-20 rounded-full object-cover ring-2 ring-gray-100 flex-shrink-0 lg:mb-3" />
            ) : (
              <div className="w-16 h-16 lg:w-20 lg:h-20 rounded-full artist-grad-bg flex items-center justify-center text-white text-2xl font-semibold flex-shrink-0 lg:mb-3">
                {(firstName[0] || "A").toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <h1 className="text-lg lg:text-xl font-semibold text-[#111]">Hey, {firstName} 🎉</h1>
              {isPro ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full bg-pink-50 text-[#ec008c] border border-pink-200 mt-1.5">
                  <Star size={11} className="fill-[#ec008c] text-[#ec008c]" /> Artswrk PRO
                </span>
              ) : user?.artswrkBasic ? (
                <span className="inline-flex items-center gap-1 text-xs font-semibold px-2.5 py-1 rounded-full bg-gray-100 text-gray-600 border border-gray-200 mt-1.5">
                  Artswrk Basic
                </span>
              ) : null}
            </div>
          </div>

          <a
            href="/app/profile"
            className="mt-4 w-full flex items-center justify-center gap-1.5 text-sm font-semibold text-white bg-[#111] px-4 py-2.5 rounded-xl hover:opacity-80 transition-opacity"
          >
            View Profile <ArrowRight size={14} />
          </a>
        </div>

        {/* Your Tasks */}
        <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
          <button
            onClick={() => setTasksOpen(o => !o)}
            className="w-full flex items-center justify-between px-5 py-4"
          >
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-[#111]">Your Tasks</span>
              {taskCount > 0 && (
                <span className="min-w-5 h-5 px-1 rounded-full bg-[#ec008c] text-white text-[10px] font-semibold flex items-center justify-center">
                  {taskCount}
                </span>
              )}
            </div>
            <ChevronRight size={16} className={`text-gray-400 transition-transform ${tasksOpen ? "rotate-90" : ""}`} />
          </button>
          {tasksOpen && (
            <div className="px-5 pb-4 space-y-2">
              {/* One line, not a row per booking: in a 288px column three of
                  them all truncated to "Complete booking · Fancy…" and said
                  less than a single count does. */}
              {hoursDue.length > 0 && (
                <div
                  className="flex items-start gap-3 p-3 rounded-xl bg-amber-50 cursor-pointer hover:bg-amber-100 transition-colors"
                  onClick={() => window.location.href = hoursDue.length === 1 ? artistTaskHref(hoursDue[0]) : "/app/bookings"}
                >
                  <Clock size={16} className="text-amber-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-[#111]">
                      Submit Invoice ({hoursDue.length})
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {hoursDue.length === 1
                        ? `${shortBookingDate(hoursDue[0])} — submit your hours to get paid`
                        : "Complete these bookings to get paid"}
                    </p>
                  </div>
                  <ChevronRight size={14} className="text-gray-400 flex-shrink-0 mt-0.5" />
                </div>
              )}
              {unreadMessages > 0 && (
                <div
                  className="flex items-start gap-3 p-3 rounded-xl bg-gray-50 cursor-pointer hover:bg-gray-100 transition-colors"
                  onClick={() => window.location.href = "/app/messages"}
                >
                  <MessageSquare size={16} className="text-[#ec008c] flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-[#111]">
                      {unreadMessages === 1 ? "1 unread message" : `${unreadMessages} unread messages`}
                    </p>
                    <p className="text-xs text-gray-500 mt-0.5">Tap to open your inbox</p>
                  </div>
                  <ChevronRight size={14} className="text-gray-400 flex-shrink-0 mt-0.5" />
                </div>
              )}
              {needsPayout && (
                <div
                  className="flex items-start gap-3 p-3 rounded-xl bg-blue-50 cursor-pointer hover:bg-blue-100 transition-colors"
                  onClick={() => connectStripe.mutate({ origin: window.location.origin })}
                >
                  <Banknote size={16} className="text-blue-600 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-[#111]">Connect your payout account</p>
                    <p className="text-xs text-gray-500 mt-0.5">You need this before you can invoice a client</p>
                  </div>
                  <ChevronRight size={14} className="text-gray-400 flex-shrink-0 mt-0.5" />
                </div>
              )}
              {taskCount === 0 && (
                <p className="text-xs text-gray-400 py-1">No pending tasks — you're all caught up!</p>
              )}
              {!isPro && (
                /* Goes to the plan picker in Settings rather than straight into
                   Stripe. Checkout is a commitment, and this button sits in a
                   "Your Tasks" list next to things like unread messages — it
                   should not be the one row that opens a payment page. The
                   picker is also the only place the annual/monthly choice is
                   made with the right trial attached to each. */
                <button
                  type="button"
                  onClick={() => navigate("/app/settings?section=subscription")}
                  className="flex w-full items-center justify-between gap-3 mt-2 p-3 rounded-xl bg-gradient-to-r from-pink-50 to-orange-50 border border-pink-100 hover:border-pink-200 transition-colors group text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-[#111]">
                      {user?.artswrkBasic ? "Upgrade to Artswrk PRO" : "See membership options"}
                    </span>
                    <span className="block text-xs text-gray-500 mt-0.5">
                      {user?.artswrkBasic
                        ? "PRO jobs average $500+ a booking — $110/year or $10.99/month"
                        : "Basic $30/year, or PRO $110/year with a 7-day free trial"}
                    </span>
                  </span>
                  <ArrowRight size={13} className="text-[#ec008c] group-hover:translate-x-0.5 transition-transform flex-shrink-0" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Payouts — connected Stripe account status, always visible */}
        {!connectStatusLoading && (
          <div className="bg-white rounded-2xl border border-gray-100 p-5">
            <div className="flex items-center gap-2 mb-2">
              <Banknote size={16} className={connectStatus?.connected ? "text-green-600" : "text-gray-400"} />
              <span className="text-sm font-semibold text-[#111]">Payouts</span>
            </div>
            {connectStatus?.connected ? (
              <>
                <div className="flex items-center gap-1.5 text-xs font-semibold text-green-600 mb-3">
                  <CheckCircle2 size={13} /> Connected to Stripe
                </div>
                <button
                  onClick={() => manageStripe.mutate()}
                  disabled={manageStripe.isPending}
                  className="w-full flex items-center justify-center gap-1.5 text-xs font-semibold text-[#111] bg-gray-50 border border-gray-200 px-4 py-2.5 rounded-xl hover:bg-gray-100 transition-colors disabled:opacity-50"
                >
                  {manageStripe.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
                  Manage Connection
                </button>
              </>
            ) : (
              <>
                <p className="text-xs text-gray-500 mb-3">Connect a Stripe account so you can get paid for bookings.</p>
                <button
                  onClick={() => {
                    // A half-finished profile has nowhere for Stripe to send an
                    // OAuth callback that makes sense — send them to finish
                    // onboarding first instead of erroring mid-flow.
                    if (!user?.userSignedUp) {
                      navigate("/artist-onboarding");
                      return;
                    }
                    connectStripe.mutate({ origin: window.location.origin });
                  }}
                  disabled={connectStripe.isPending}
                  className="w-full flex items-center justify-center gap-1.5 text-xs font-semibold text-white bg-[#111] px-4 py-2.5 rounded-xl hover:opacity-80 transition-opacity disabled:opacity-50"
                >
                  {connectStripe.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
                  Connect to Stripe
                </button>
              </>
            )}
          </div>
        )}

        {/* Benefits teaser — only promoted once there's something real to show.
            Enterprise gets benefits:[] from the server, so this naturally
            never renders for them without any extra check here. */}
        {benefitsCount > 0 && (
          <a
            href="/app/benefits"
            className="block bg-gradient-to-br from-pink-50 to-orange-50 border border-pink-100 rounded-2xl p-5 hover:border-pink-200 transition-colors"
          >
            <div className="flex items-center gap-2 mb-1.5">
              <Gift size={16} className="text-[#ec008c]" />
              <span className="text-sm font-semibold text-[#111]">Partner Benefits</span>
            </div>
            <p className="text-xs text-gray-600 leading-relaxed mb-2">
              {benefitsData?.locked
                ? `$1000+ in savings waiting — unlock ${benefitsCount} partner discount${benefitsCount !== 1 ? "s" : ""} with Artswrk PRO.`
                : `${benefitsCount} exclusive discount${benefitsCount !== 1 ? "s" : ""} from studios, classes & more — just for Artswrk artists.`}
            </p>
            <span className="text-xs font-semibold text-[#ec008c]">{benefitsData?.locked ? "Unlock with PRO →" : "See what's included →"}</span>
          </a>
        )}
      </div>

      {/* ── Right column: jobs (primary CTA) ──────────────────────────── */}
      <div className="flex-1 min-w-0 w-full overflow-x-hidden space-y-6">

        {/* PRO Jobs — horizontal scroll cards, first: they're the higher-value work */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-semibold text-[#111] flex items-center gap-2">
              Jobs PRO <span className="text-base">⭐</span>
            </h2>
            <a href="/app/pro-jobs" className="text-sm font-semibold text-gray-600 hover:text-[#111] flex items-center gap-1">
              View PRO Jobs <ArrowRight size={14} />
            </a>
          </div>

          {proLoading ? (
            <div className="flex gap-3 overflow-hidden">
              {[1,2,3].map(i => <div key={i} className="flex-shrink-0 w-56 h-36 bg-white rounded-2xl border border-gray-100 animate-pulse" />)}
            </div>
          ) : !proJobs?.length ? (
            <div className="p-6 text-center bg-white rounded-2xl border border-dashed border-gray-200">
              <p className="text-sm text-gray-400">No PRO jobs available right now — check back soon.</p>
            </div>
          ) : (
            <div className="flex gap-3 overflow-x-auto pb-2 -mx-1 px-1" style={{ scrollbarWidth: "none" }}>
              {featuredProJobs.map((job: any) => {
                const isApplied = appliedProJobIds.has(job.id);
                const title = job.serviceType || job.title || "Job";
                const company = job.company || "";
                const location = job.workFromAnywhere ? "Work From Anywhere" : (formatLocation(job.location) ?? "Work From Anywhere");
                return (
                  <div key={job.id} className="flex-shrink-0 w-56 bg-white rounded-2xl border border-gray-100 overflow-hidden flex flex-col relative">
                    <span className="absolute top-2 right-2 z-10 flex items-center gap-0.5 text-[10px] font-semibold text-[#ec008c] bg-pink-50 border border-pink-200 px-1.5 py-0.5 rounded-full">
                      <Star size={9} className="fill-[#ec008c] text-[#ec008c]" /> PRO
                    </span>
                    {/* The brand leads the card */}
                    <BrandLogo name={company || title} logo={job.logo} className="w-full h-28 text-2xl border-0 border-b" imgClassName="p-3" />
                    <div className="p-4 flex flex-col flex-1 justify-between">
                      <div>
                        {company && <p className="text-sm font-semibold text-[#111] truncate">{company}</p>}
                        <p className="text-xs text-gray-600 mt-0.5 line-clamp-2 leading-snug">{title}</p>
                        <p className="text-xs text-gray-400 flex items-center gap-1 mt-1">
                          <MapPin size={9} /> {location}
                        </p>
                      </div>
                      <a
                        href={toProJobUrl({ id: job.id, company: job.company || null, serviceType: job.serviceType || null })}
                        className={`mt-3 w-full text-xs font-semibold px-3 py-2 rounded-lg flex items-center justify-center gap-1 transition-opacity ${
                          isApplied
                            ? "text-green-700 bg-green-50 border border-green-200 hover:bg-green-100"
                            : "text-white bg-[#111] hover:opacity-80"
                        }`}
                      >
                        {isApplied ? "View Application →" : <>Apply <ArrowRight size={11} /></>}
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Jobs for You — local to the artist's saved location, always shown */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-semibold text-[#111]">Jobs for You</h2>
            <a href="/app/jobs" className="text-sm font-semibold text-gray-600 hover:text-[#111]">View All</a>
          </div>

          <div className="space-y-2">
            {feedLoading || (!nearbyJobs.length && proLoading) ? (
              <div className="p-8 text-center bg-white rounded-2xl border border-gray-100">
                <div className="w-6 h-6 border-2 border-gray-200 border-t-[#ec008c] rounded-full animate-spin mx-auto" />
              </div>
            ) : !nearbyJobs.length ? competitionJobs.length > 0 ? null : (
              <div className="p-6 text-center bg-white rounded-2xl border border-dashed border-gray-200">
                <p className="text-sm text-gray-500">No jobs near you match your services right now.</p>
                <a href="/app/jobs" className="mt-1 inline-block text-sm font-semibold text-[#ec008c] hover:underline">Browse all jobs</a>
              </div>
            ) : nearbyJobs.map((job: any) => {
              const studio = job.clientCompanyName || job.clientName || "Studio";
              const location = formatLocation(job.locationAddress) ?? "";
              const ago = postedAgo(job.createdAt);
              const rate = formatRate(job);
              const dateLabel = formatJobCardDate(job);
              const jobDetailUrl = jobPath(job);
              const isApplied = appliedJobIds.has(job.id);
              return (
                <div key={job.id} className="flex items-start gap-3 p-4 rounded-xl border border-gray-100 bg-white hover:border-gray-200 hover:shadow-sm transition-all duration-150">
                  <BrandLogo name={studio} logo={job.clientLogo} imgClassName="" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2 mb-1">
                      <div className="min-w-0">
                        <h3 className="font-semibold text-[#111] text-sm leading-tight truncate">{getJobTitle(job.title, job.description, studio)}</h3>
                        <p className="text-xs font-semibold text-gray-700 truncate mt-0.5">{studio}</p>
                      </div>
                      <a
                        href={jobDetailUrl}
                        className={`flex-shrink-0 px-3 py-1 rounded-full text-xs font-semibold transition-all ${
                          isApplied
                            ? "text-green-700 bg-green-50 border border-green-200 hover:bg-green-100"
                            : "text-white bg-[#111] hover:opacity-80"
                        }`}
                      >
                        {isApplied ? "View Application →" : "Apply →"}
                      </a>
                    </div>
                    <div className="flex items-center gap-1 text-xs text-gray-400 mb-2">
                      {location && <><MapPin size={10} /><span>{location}</span></>}
                      {ago && <><span>·</span><span>Posted {ago}</span></>}
                    </div>
                    <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2 text-xs">
                      {dateLabel && <span className="flex items-center gap-1 text-[#ec008c] font-medium"><Clock size={10} />{dateLabel}</span>}
                      <span className="font-medium border rounded-full px-2 py-0.5 text-gray-600 border-gray-200 self-start">{rate || "Open rate"}</span>
                    </div>
                  </div>
                </div>
              );
            })}

            {competitionJobs.length > 0 && (
              <>
                <div className={nearbyJobs.length ? "pt-4 pb-1" : "pb-1"}>
                  <h3 className="text-sm font-semibold text-[#111]">Dance competitions hiring now</h3>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {nearbyJobs.length ? "Only a few jobs near you right now." : "No jobs near you right now."} These brands are hiring beyond your area.
                  </p>
                </div>
                {competitionJobs.map((job: any) => {
                  const company = job.company || "Dance Competition";
                  const isApplied = appliedProJobIds.has(job.id);
                  const location = job.workFromAnywhere ? null : formatLocation(job.location);
                  return (
                    <a
                      key={`pro-${job.id}`}
                      href={toProJobUrl({ id: job.id, company: job.company ?? null, serviceType: job.serviceType ?? null })}
                      className="flex items-center gap-3 p-4 rounded-xl border border-pink-100 bg-white hover:border-pink-200 hover:shadow-sm transition-all duration-150"
                    >
                      <BrandLogo name={company} logo={job.logo} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-[#111] truncate">{company}</p>
                        <p className="text-xs text-gray-600 line-clamp-2 mt-0.5">{job.serviceType || "Open Position"}</p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1.5 text-xs text-gray-400">
                          <span className="flex items-center gap-0.5 text-[10px] font-semibold text-[#ec008c] bg-pink-50 border border-pink-200 px-1.5 py-0.5 rounded-full">
                            <Star size={9} className="fill-[#ec008c] text-[#ec008c]" /> PRO
                          </span>
                          {location && <span className="flex items-center gap-1"><MapPin size={10} />{location}</span>}
                          {job.budget && <span className="font-medium text-gray-600">{job.budget}</span>}
                        </div>
                      </div>
                      <span
                        className={`flex-shrink-0 px-3 py-1 rounded-full text-xs font-semibold ${
                          isApplied ? "text-green-700 bg-green-50 border border-green-200" : "text-white bg-[#111]"
                        }`}
                      >
                        {isApplied ? "Applied" : "Apply →"}
                      </span>
                    </a>
                  );
                })}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Jobs Tab ─────────────────────────────────────────────────────────────────

type JobsSubTab = "jobs-for-you" | "pro-jobs" | "applications";

function JobsTab({ user }: { user: any }) {
  const { start: startUpgrade, pending: upgradePending } = useUpgrade();
  // Support deep-linking into a specific subtab via ?tab=applications (etc.),
  // e.g. the "View My Applications" link from the job apply flow.
  const searchStr = useSearch();
  const [subTab, setSubTab] = useState<JobsSubTab>(() => {
    const params = new URLSearchParams(searchStr);
    const tab = params.get("tab");
    return tab === "pro-jobs" || tab === "applications" ? tab : "jobs-for-you";
  });

  const { data: jobsFeed, isLoading: feedLoading } = trpc.artistDashboard.getJobsFeed.useQuery({ limit: 30, offset: 0 });
  const { data: proJobs, isLoading: proLoading } = trpc.artistDashboard.getProJobsFeed.useQuery({ limit: 30, offset: 0 });
  const { data: applications, isLoading: appsLoading } = trpc.artistDashboard.getProApplications.useQuery();
  const appliedProJobIds = new Set((applications as any[] ?? []).map((a: any) => a.premiumJobId).filter(Boolean));
  const { data: regularApps } = trpc.jobs.myApplications.useQuery({ limit: 100 });
  const appliedRegularIds = new Set((regularApps as any[] ?? []).map((a: any) => a.jobId).filter(Boolean));

  const subTabBtn = (tab: JobsSubTab, label: string) => (
    <button
      onClick={() => setSubTab(tab)}
      className={`px-4 py-2 text-sm font-semibold rounded-full transition-colors ${
        subTab === tab ? "bg-[#111] text-white" : "text-gray-600 hover:bg-gray-100"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold text-[#111]">Jobs</h2>
      </div>

      {/* Sub-tab bar */}
      <div className="overflow-x-auto -mx-4 px-4 md:mx-0 md:px-0" style={{ scrollbarWidth: "none" }}>
        <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-full w-fit min-w-max">
          {subTabBtn("jobs-for-you", "Jobs For You")}
          {subTabBtn("pro-jobs", "PRO Jobs ⭐️")}
          {subTabBtn("applications", "Applications")}
        </div>
      </div>

      {/* Jobs For You */}
      {subTab === "jobs-for-you" && (
        <div className="bg-white rounded-2xl border border-gray-100">
          {feedLoading ? (
            <div className="p-8 text-center"><div className="w-6 h-6 border-2 border-gray-200 border-t-[#ec008c] rounded-full animate-spin mx-auto" /></div>
          ) : !jobsFeed?.length ? (
            <div className="p-8 text-center">
              <Briefcase size={36} className="mx-auto text-gray-300 mb-3" />
              <p className="text-sm font-semibold text-gray-700 mb-1">No jobs right now</p>
              <p className="text-sm text-gray-500 mb-4">Make sure your profile is complete so hirers can find you.</p>
              <a href="/app/artists" className="inline-flex items-center px-4 py-2 rounded-full text-xs font-semibold text-white bg-[#111] hover:opacity-80 transition-opacity">
                Browse artist profiles →
              </a>
            </div>
          ) : (
            <div className="divide-y divide-gray-50">
              {jobsFeed.map((job: any) => {
                const isApplied = appliedRegularIds.has(job.id);
                const jobDetailUrl = jobPath(job);
                return (
                  <div key={job.id} className="flex items-start gap-3 p-4">
                    <StudioAvatar name={job.studioName || job.creatorName || "Studio"} logo={job.logo} size="md" />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-[#111]">{job.studioName || job.creatorName}</p>
                      <p className="text-sm text-gray-700">{job.title || job.serviceType}</p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        {job.workFromAnywhere ? "Work From Anywhere" : (formatLocation(job.location) ?? "Location TBD")}
                        {job.postedAgo ? ` · Posted ${job.postedAgo}` : ""}
                      </p>
                      <div className="flex items-center gap-3 mt-1 text-xs text-gray-500">
                        {job.rate && <span className="flex items-center gap-1"><CreditCard size={10} /> {job.rate}</span>}
                      </div>
                    </div>
                    <a
                      href={jobDetailUrl}
                      className={`flex-shrink-0 text-xs font-semibold px-3 py-1.5 rounded-full transition-all ${
                        isApplied
                          ? "text-green-700 bg-green-50 border border-green-200 hover:bg-green-100"
                          : "text-white bg-[#111] hover:opacity-80"
                      }`}
                    >
                      {isApplied ? "View Application →" : "Apply"}
                    </a>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* PRO Jobs */}
      {subTab === "pro-jobs" && (
        <div className="bg-white rounded-2xl border border-gray-100">
          {proLoading ? (
            <div className="p-8 text-center"><div className="w-6 h-6 border-2 border-gray-200 border-t-[#ec008c] rounded-full animate-spin mx-auto" /></div>
          ) : !proJobs?.length ? (
            <div className="p-8 text-center">
              <Star size={36} className="mx-auto text-gray-300 mb-3" />
              <p className="text-sm font-semibold text-gray-700 mb-1">No PRO jobs right now</p>
              <p className="text-sm text-gray-500 mb-4">New PRO jobs are posted regularly. Check back soon!</p>
              <button
                type="button"
                onClick={() => startUpgrade({ audience: "artist" })}
                className="inline-flex items-center px-4 py-2 rounded-full text-xs font-semibold text-white artist-grad-bg hover:opacity-80 transition-opacity"
              >
                Upgrade to PRO →
              </button>
            </div>
          ) : (
            <div className="divide-y divide-gray-50">
              {proJobs.map((job: any) => {
                const isApplied = appliedProJobIds.has(job.id);
                return (
                  <div key={job.id} className="flex items-center justify-between p-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <StudioAvatar name={job.companyName || "Company"} logo={job.logo} size="sm" />
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#111] truncate">{job.serviceType}</p>
                        <p className="text-xs text-gray-500">{job.companyName}</p>
                        <p className="text-xs text-gray-400 flex items-center gap-1 mt-0.5">
                          <MapPin size={10} /> {job.workFromAnywhere ? "Work From Anywhere" : (formatLocation(job.location) ?? "Location TBD")}
                        </p>
                      </div>
                    </div>
                    <a
                      href={toProJobUrl({ id: job.id, company: job.companyName || null, serviceType: job.serviceType || null })}
                      className={`flex-shrink-0 text-xs font-semibold px-3 py-1.5 rounded-full flex items-center gap-1 transition-all ${
                        isApplied
                          ? "text-green-700 bg-green-50 border border-green-200 hover:bg-green-100"
                          : "text-gray-700 border border-gray-200 hover:bg-gray-50"
                      }`}
                    >
                      {isApplied ? "View Application →" : <>Apply <ArrowRight size={11} /></>}
                    </a>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Applications */}
      {subTab === "applications" && (
        <div className="bg-white rounded-2xl border border-gray-100">
          {appsLoading ? (
            <div className="p-8 text-center"><div className="w-6 h-6 border-2 border-gray-200 border-t-[#ec008c] rounded-full animate-spin mx-auto" /></div>
          ) : !applications?.length ? (
            <div className="p-8 text-center">
              <CheckCircle2 size={36} className="mx-auto text-gray-300 mb-3" />
              <p className="text-sm font-semibold text-gray-700 mb-1">No applications yet</p>
              <p className="text-sm text-gray-500 mb-4">Browse PRO jobs and apply to start tracking here.</p>
              <button
                onClick={() => setSubTab("pro-jobs")}
                className="inline-flex items-center px-4 py-2 rounded-full text-xs font-semibold text-white bg-[#111] hover:opacity-80 transition-opacity"
              >
                Browse PRO jobs →
              </button>
            </div>
          ) : (
            <div className="divide-y divide-gray-50">
              {applications.map((app: any) => (
                <div key={app.id} className="flex items-center justify-between p-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <StudioAvatar name={app.companyName || "Company"} logo={app.logo} size="sm" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#111] truncate">{app.jobTitle}</p>
                      <p className="text-xs text-gray-500">{app.companyName}</p>
                      <p className="text-xs text-gray-400 mt-0.5">{app.appliedAt ? new Date(app.appliedAt).toLocaleDateString() : ""}</p>
                    </div>
                  </div>
                  <span className={`flex-shrink-0 text-xs font-semibold px-2.5 py-1 rounded-full ${
                    app.status === "Accepted" ? "bg-green-50 text-green-700" :
                    app.status === "Rejected" ? "bg-red-50 text-red-700" :
                    "bg-pink-50 text-[#ec008c]"
                  }`}>
                    {app.status || "Pending"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Bookings Tab ─────────────────────────────────────────────────────────────────

type BookingFilter = "action" | "upcoming" | "completed" | "all";

function bookingDate(b: any): Date | null {
  return b.startDate ? new Date(b.startDate) : b.jobStartDate ? new Date(b.jobStartDate) : b.createdAt ? new Date(b.createdAt) : null;
}

function formatBookingDate(b: any): string {
  const d = bookingDate(b);
  if (!d) return "";
  return d.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

/** The compact form for a task row — "Wed, Oct 8". */
function shortBookingDate(b: any): string {
  const d = bookingDate(b);
  return d ? d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "";
}

/**
 * The date a booking is filed under in the list. One waiting on payment files
 * under the day it was invoiced — when the artist became owed — rather than
 * the day the work started. The work date still decides upcoming vs. completed.
 */
function listDate(b: any): Date | null {
  const invoicedAt = b.artswrkInvoiceSubmittedAt ?? b.periodSubmittedAt;
  if (b.bookingStatus === "Pay Now" && invoicedAt) return new Date(invoicedAt);
  return bookingDate(b);
}

/** "Pay Now" is the client's call to action — the artist is waiting to be paid. */
function artistStatusLabel(status: string): string {
  return status === "Pay Now" ? "Payment Pending" : status;
}

function isUpcoming(b: any): boolean {
  // A week waiting on hours is still to-do, not completed, whatever its date.
  if (b.periodDue) return true;
  const s = b.bookingStatus?.toLowerCase() ?? "";
  if (s === "completed" || s === "cancelled") return false;
  const d = bookingDate(b);
  if (!d) return false;
  return d >= new Date(new Date().toDateString()); // today at midnight
}

// ── Booking row (list item) ───────────────────────────────────────────────────

/**
 * Every booking row the artist sees — weekly class bookings expanded to one row
 * per week. Memoized: week rows are new objects each time they're built, and the
 * Bookings tab's deep-link effect would otherwise re-open one on every render.
 */
function useArtistBookingRows() {
  const { data, isLoading: confirmationsLoading } = trpc.artistDashboard.myConfirmations.useQuery();
  const { data: adminBookings, isLoading: adminLoading } = trpc.bookingPeriods.myAdminBookings.useQuery();
  const rows = useMemo(
    () => expandWeeklyBookingRows(data ?? [], (adminBookings as any[]) ?? []),
    [data, adminBookings],
  );
  return { rows, isLoading: confirmationsLoading || adminLoading };
}

function BookingRow({ booking, onClick }: { booking: any; onClick: () => void }) {
  const studio = booking.clientCompanyName ?? booking.clientFirstName ?? `Client #${booking.clientUserId}`;
  const rate = booking.artistRate ?? booking.clientRate;
  // What they'll be paid, not the rate it's built from — a 4-hour class at $55
  // is $220 to the artist, and the row used to say "+$55.00".
  const total = artistBookingTotal(booking);
  // The per-hour rate is hourlyRate. artistRate is a TOTAL on a confirmed
  // applicant, so reading it here printed "3.25 hrs × $195.00/hr".
  const unitRate = booking.hourlyRate ?? rate;
  const hourly = isHourlyRateBooking(booking) && Number(booking.hours) > 0 && typeof unitRate === "number";
  const rateLabel = total == null
    ? String(rate ?? "")
    : `+$${total.toFixed(2)}`;
  const rateDetail = hourly ? `${formatHours(booking.hours)} hrs × $${Number(unitRate).toFixed(2)}/hr` : null;
  const status = booking.bookingStatus ?? "Confirmed";
  // A booking that has been worked and not completed is the artist's move, not
  // the studio's. "Confirmed" read as settled and told them nothing to do.
  const needsAction = needsArtistAction(booking);
  const statusLabel = needsAction ? "Complete Booking" : artistStatusLabel(status);
  const statusColor =
    needsAction ? "text-amber-700 bg-amber-50"
    : status === "Completed" || status === "Paid" ? "text-green-600 bg-green-50"
    : status === "Cancelled" ? "text-red-500 bg-red-50"
    : status === "Pay Now" ? "text-[#ec008c] bg-pink-50"
    : status === "Submit Hours" ? "text-amber-700 bg-amber-50"
    : status === "No class" ? "text-gray-400 bg-gray-100"
    : "text-blue-600 bg-blue-50";

  return (
    <button
      onClick={onClick}
      className="w-full bg-white rounded-2xl border border-gray-100 p-4 flex items-center gap-4 hover:shadow-sm hover:border-gray-200 transition-all text-left"
    >
      {booking.clientPhoto ? (
        <img src={booking.clientPhoto} alt={studio} className="w-14 h-14 rounded-xl object-contain bg-gray-50 p-1 flex-shrink-0 border border-gray-100" />
      ) : (
        <div className="w-14 h-14 rounded-xl bg-gradient-to-br from-[#ff7171] to-[#ec008c] flex items-center justify-center text-white font-black text-xl flex-shrink-0">
          {(studio[0] || "?").toUpperCase()}
        </div>
      )}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-bold text-[#111] truncate">{studio}</p>
        {rate != null && (
          <p className="text-sm text-gray-700 font-semibold mt-0.5">
            {rateLabel}
            {rateDetail && <span className="text-xs font-normal text-gray-400 ml-1.5">{rateDetail}</span>}
          </p>
        )}
        <span className={`inline-block mt-1 text-xs font-semibold px-2 py-0.5 rounded-full ${statusColor}`}>{statusLabel}</span>
      </div>
      <ChevronRight size={18} className="text-gray-300 flex-shrink-0" />
    </button>
  );
}

// ── Booking Detail ────────────────────────────────────────────────────────────

function BookingDetail({ booking, onBack }: { booking: any; onBack: () => void }) {
  const utils = trpc.useUtils();
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [paymentOpen, setPaymentOpen] = useState(true);
  const [reimbNote, setReimbNote] = useState("");
  const [reimbValue, setReimbValue] = useState("");
  const [reimbFile, setReimbFile] = useState<File | null>(null);
  const [invoiceNotes, setInvoiceNotes] = useState("");
  const [artistRate, setArtistRate] = useState(booking.artistRate?.toString() ?? "");
  const [classHours, setClassHours] = useState(formatHours(booking.hours));
  const fileInputRef = useRef<HTMLInputElement>(null);

  const studio = booking.clientCompanyName ?? booking.clientFirstName ?? `Client #${booking.clientUserId}`;
  // A booking with no job behind it carries its own description — use it.
  const jobTitle = (booking.jobDescription ?? booking.description ?? "").split("\n")[0].slice(0, 80) || null;
  // null paymentMethod = historical → treat as "artswrk"
  const effectiveMethod: "artswrk" | "direct" = (booking.paymentMethod === "direct") ? "direct" : "artswrk";
  const isAlreadyPaid = booking.paymentStatus?.toLowerCase() === "paid";
  const isInvoiceSubmitted = !!booking.artswrkInvoiceSubmittedAt;
  /** Set when this row is one week of a weekly class booking (see lib/weeklyBookings). */
  const period = booking.period ?? null;
  const [submitOpen, setSubmitOpen] = useState(false);
  /** Weekly classes are invoiced per week (rate x hours), never as one flat total. */
  const isWeeklyClassBooking = !!period || (!!booking.isAdminBooking && !!booking.isRecurring);
  // Any booking whose stored rate is per hour — a class date, a legacy weekly
  // class, or admin work billed hourly. The old check was recurringSeriesId
  // alone, so McKell's 36 hours of admin support at $18/hr invoiced as $18.
  const isClassDateBooking = isHourlyRateBooking(booking);
  const isDirectConfirmed = !!booking.directPayConfirmedAt;
  const rate = parseFloat(artistRate) || 0;

  const setPaymentMethod = trpc.artistDashboard.setPaymentMethod.useMutation({
    onSuccess: () => utils.artistDashboard.myConfirmations.invalidate(),
  });

  const confirmDirectPay = trpc.artistDashboard.confirmDirectPayment.useMutation({
    onSuccess: () => utils.artistDashboard.myConfirmations.invalidate(),
  });

  const { data: reimbursements } = trpc.artistDashboard.getReimbursements.useQuery({ bookingId: booking.id });
  const addReimbursement = trpc.artistDashboard.addReimbursement.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
      utils.artistDashboard.getReimbursements.invalidate({ bookingId: booking.id });
      setReimbNote(""); setReimbValue(""); setReimbFile(null); setNoReceipt(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    },
  });
  const removeReimbursement = trpc.artistDashboard.removeReimbursement.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
      utils.artistDashboard.getReimbursements.invalidate({ bookingId: booking.id });
    },
    onError: (e: any) => toast.error(e.message || "Couldn't remove that expense"),
  });
  const uploadReceipt = trpc.artistDashboard.uploadReimbursementReceipt.useMutation();
  const submitInvoice = trpc.artistDashboard.submitArtswrkInvoice.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
      toast.success("Invoice submitted to Artswrk!");
    },
    onError: (e: any) => toast.error(e.message || "Failed to submit invoice"),
  });
  const { data: connectStatus } = trpc.artistDashboard.stripeConnectStatus.useQuery();
  const connectStripe = trpc.artistDashboard.createStripeConnectUrl.useMutation({
    onSuccess: ({ url }) => { window.location.href = url; },
    onError: (e: any) => toast.error(e.message || "Couldn't start Stripe connect"),
  });

  // An expense with no receipt, on the artist's word. Some genuinely have
  // none — a cash toll, a lost slip — and a hard file requirement meant those
  // artists could not finish the booking at all.
  const [noReceipt, setNoReceipt] = useState(false);
  const totalReimb = period ? 0 : (reimbursements ?? []).reduce((s: number, r: any) => s + (r.value ?? 0), 0);
  // `rate` is bookings.artistRate, which is ALREADY the total for the booking
  // (Bubble stored $50/hr × 5 hrs as 250, and native confirms now do the same).
  // Multiplying by hours here double-counted every hourly booking, and because
  // "hourly" was inferred from `hours` being set at all, it also multiplied 365
  // FLAT-rate bookings that happen to record hours. Never multiply.
  const actualClassHours = Number(classHours);
  // A class date can't run longer than a day; an admin booking bills a whole
  // period of work in one line. A flat 24 left McKell's 36h10m booking with a
  // permanently greyed-out Submit button and nothing to explain it.
  const hoursCap = maxInvoiceHours(booking);
  const earnedAmount = isClassDateBooking
    ? Number(booking.hourlyRate ?? booking.artistRate ?? 0) * (Number.isFinite(actualClassHours) ? actualClassHours : 0)
    : rate;
  const processingFee = processingFeeFor(earnedAmount + totalReimb);
  const invoiceTotal = earnedAmount + totalReimb + processingFee;

  async function handleAddReimbursement() {
    // Either a receipt, or the artist saying outright that there isn't one.
    if (!reimbValue || isNaN(parseFloat(reimbValue))) return;
    if (!reimbFile && !noReceipt) return;
    let fileUrl: string | undefined;
    if (reimbFile) {
      const reader = new FileReader();
      const base64 = await new Promise<string>((resolve) => {
        reader.onload = (e) => resolve((e.target?.result as string).split(",")[1]);
        reader.readAsDataURL(reimbFile);
      });
      const res = await uploadReceipt.mutateAsync({ fileName: reimbFile.name, fileBase64: base64, mimeType: reimbFile.type });
      fileUrl = res.url;
    }
    addReimbursement.mutate({
      bookingId: booking.id, value: parseFloat(reimbValue),
      note: reimbNote || undefined, fileUrl, noReceipt: !fileUrl,
    });
  }

  const dateStr = formatBookingDate(booking);
  const startTime = !period && booking.startDate ? new Date(booking.startDate).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : null;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3 mb-2">
        <button onClick={onBack} className="p-2 -ml-2 rounded-xl hover:bg-gray-100 transition-colors text-gray-500 hover:text-[#111]">
          <ArrowLeft size={20} />
        </button>
        <h2 className="flex-1 text-center text-lg font-bold text-[#111]">Your Booking</h2>
        <div className="w-10" />
      </div>

      {/* Studio + message */}
      <div className="bg-white rounded-2xl border border-gray-100 p-4 flex items-center gap-3">
        {booking.clientPhoto ? (
          <img src={booking.clientPhoto} alt={studio} className="w-12 h-12 rounded-xl object-contain bg-gray-50 p-1 border border-gray-100 flex-shrink-0" />
        ) : (
          <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-[#ff7171] to-[#ec008c] flex items-center justify-center text-white font-black text-lg flex-shrink-0">
            {(studio[0] || "?").toUpperCase()}
          </div>
        )}
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-[#111] truncate">{studio}</p>
          {jobTitle && <p className="text-xs text-gray-500 truncate">{jobTitle}</p>}
        </div>
        <a
          href="/app/messages"
          className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#111] text-white text-xs font-semibold hover:bg-gray-800 transition-colors whitespace-nowrap flex-shrink-0"
        >
          <MessageSquare size={12} /> Message
        </a>
      </div>

      {/* Booking Details */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <button
          onClick={() => setDetailsOpen(v => !v)}
          className="w-full px-5 py-4 flex items-center justify-between text-sm font-bold text-[#111] hover:bg-gray-50 transition-colors"
        >
          Booking Details
          <ChevronRight size={16} className={`text-gray-400 transition-transform ${detailsOpen ? "rotate-90" : ""}`} />
        </button>
        {detailsOpen && (
          <div className="px-5 pb-5 space-y-4 border-t border-gray-50">
            <div className="grid grid-cols-1 gap-4 pt-4">
              <div>
                <p className="text-xs font-bold text-gray-500 mb-0.5">Client</p>
                <p className="text-sm text-[#111]">{studio}</p>
              </div>
              {dateStr && (
                <div>
                  <p className="text-xs font-bold text-gray-500 mb-0.5">Date & Time</p>
                  <p className="text-sm text-[#111]">{dateStr}{startTime ? ` · ${startTime}` : ""}</p>
                </div>
              )}
              {booking.jobLocation && (
                <div>
                  <p className="text-xs font-bold text-gray-500 mb-0.5">Location</p>
                  <p className="text-sm text-[#111]">{booking.jobLocation}</p>
                </div>
              )}
              {(booking.jobDescription ?? booking.description) && (
                <div>
                  <p className="text-xs font-bold text-gray-500 mb-0.5">Details</p>
                  <RichText html={booking.jobDescription ?? booking.description} className="text-sm text-[#111]" />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Payment Details */}
      <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
        <button
          onClick={() => setPaymentOpen(v => !v)}
          className="w-full px-5 py-4 flex items-center justify-between text-sm font-bold text-[#111] hover:bg-gray-50 transition-colors"
        >
          <span>Payment Details</span>
          <div className="flex items-center gap-2">
            {(isInvoiceSubmitted || isDirectConfirmed) && (
              <span className="text-xs font-semibold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">Paid</span>
            )}
            <ChevronRight size={16} className={`text-gray-400 transition-transform ${paymentOpen ? "rotate-90" : ""}`} />
          </div>
        </button>

        {paymentOpen && (
          <div className="px-5 pb-5 border-t border-gray-50 space-y-5 pt-4">

            {/* Already paid — just show confirmation, hide all forms */}
            {isAlreadyPaid && (
              <div className="flex items-center gap-2.5 py-2">
                <CheckCircle2 size={18} className="text-green-500 flex-shrink-0" />
                <div>
                  <p className="text-sm font-bold text-green-700">Paid</p>
                  <p className="text-xs text-gray-400">This booking has been marked as paid.</p>
                </div>
              </div>
            )}

            {/* Payment method — the studio sets this when confirming the booking.
                For those, this is just a status readout, not something the
                artist should be able to flip. Only truly legacy bookings with
                no paymentMethod on record (from before that was captured) get
                the picker, so it can be resolved once. */}
            {!isAlreadyPaid && (
              <div>
                <p className="text-xs font-bold text-gray-500 mb-2">Payment method</p>
                {booking.paymentMethod ? (
                  <div className="flex items-center gap-2 py-2 px-3 rounded-xl bg-gray-50 border border-gray-100">
                    {effectiveMethod === "artswrk" ? (
                      <CreditCard size={14} className="text-gray-500 flex-shrink-0" />
                    ) : (
                      <Banknote size={14} className="text-gray-500 flex-shrink-0" />
                    )}
                    <span className="text-xs font-bold text-[#111]">
                      {effectiveMethod === "artswrk" ? "Paid via Artswrk" : "Paid directly by the studio"}
                    </span>
                  </div>
                ) : (
                  <>
                    <p className="text-xs text-gray-400 mb-2">Not set yet — let us know how you were paid for this booking:</p>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setPaymentMethod.mutate({ bookingId: booking.id, method: "artswrk" })}
                        className={`flex-1 py-2 rounded-xl text-xs font-bold border transition-all ${effectiveMethod === "artswrk" ? "bg-[#111] text-white border-[#111]" : "bg-white text-gray-600 border-gray-200 hover:border-gray-400"}`}
                      >
                        Paid via Artswrk
                      </button>
                      <button
                        onClick={() => setPaymentMethod.mutate({ bookingId: booking.id, method: "direct" })}
                        className={`flex-1 py-2 rounded-xl text-xs font-bold border transition-all ${effectiveMethod === "direct" ? "bg-[#111] text-white border-[#111]" : "bg-white text-gray-600 border-gray-200 hover:border-gray-400"}`}
                      >
                        Paid directly
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Reimbursements — a week's expenses are added in Submit Hours instead */}
            {!period && (reimbursements ?? []).length > 0 && (
              <div>
                <p className="text-xs font-bold text-gray-500 mb-2">Reimbursements</p>
                <div className="space-y-1.5">
                  {(reimbursements ?? []).map((r: any) => (
                    <div key={r.id} className="flex items-center justify-between text-xs bg-gray-50 rounded-lg px-3 py-2">
                      <span className="text-gray-500">${r.value?.toFixed(2)}</span>
                      <span className="text-gray-700 flex-1 px-3">{r.note || "Expense"}</span>
                      {r.fileUrl ? (
                        <a href={r.fileUrl} target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:text-blue-600 mr-2" title="View receipt">
                          <FileText size={12} />
                        </a>
                      ) : (
                        <span className="text-[10px] text-gray-400 mr-2 whitespace-nowrap" title="Added without a receipt">no receipt</span>
                      )}
                      {!isAlreadyPaid && !isInvoiceSubmitted && (
                        <button
                          type="button"
                          onClick={() => removeReimbursement.mutate({ id: r.id })}
                          disabled={removeReimbursement.isPending}
                          aria-label={`Remove ${r.note || "expense"}`}
                          title="Remove"
                          className="p-1 -mr-1 rounded-md text-gray-400 hover:text-red-500 hover:bg-red-50 transition-colors disabled:opacity-50"
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  ))}
                  <div className="flex justify-between text-xs font-bold text-[#111] px-3 pt-1">
                    <span>Reimbursements Total</span>
                    <span>${totalReimb.toFixed(2)}</span>
                  </div>
                </div>
              </div>
            )}

            {/* Add reimbursement — hidden when already paid, and on a week: an expense
                saved against the booking is never paid on a weekly invoice. */}
            {!isAlreadyPaid && !period && (
              <div>
                <p className="text-xs font-bold text-gray-500 mb-2">Add Reimbursement</p>
                <div className="bg-gray-50 rounded-xl p-3 space-y-2">
                  <div className="flex gap-2">
                    <input
                      type="text" placeholder="Description (e.g. Gas, Parking)" value={reimbNote}
                      onChange={(e) => setReimbNote(e.target.value)}
                      className="flex-1 px-3 py-2 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c]"
                    />
                    <input
                      type="number" min="0" placeholder="$" value={reimbValue}
                      onChange={(e) => setReimbValue(e.target.value)}
                      className="w-20 px-3 py-2 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c]"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors min-w-0 ${
                        reimbFile
                          ? "border-green-200 bg-green-50 text-green-700"
                          : "border-dashed border-gray-300 bg-white text-gray-600 hover:border-[#ec008c] hover:text-[#ec008c]"
                      }`}
                    >
                      <Paperclip size={12} className="flex-shrink-0" />
                      <span className="truncate">{reimbFile ? reimbFile.name.slice(0, 18) : noReceipt ? "Attach receipt" : "Attach receipt *"}</span>
                    </button>
                    {reimbFile && (
                      <button
                        type="button"
                        onClick={() => { setReimbFile(null); if (fileInputRef.current) fileInputRef.current.value = ""; }}
                        aria-label="Remove attached receipt"
                        className="p-1 rounded-md text-gray-400 hover:text-red-500"
                      >
                        <X size={12} />
                      </button>
                    )}
                    <input ref={fileInputRef} type="file" accept="image/*,application/pdf" className="hidden"
                      onChange={(e) => setReimbFile(e.target.files?.[0] ?? null)} />
                    <button
                      onClick={handleAddReimbursement}
                      title={!reimbFile && !noReceipt ? "Attach a receipt, or tick \"I don't have a receipt\"" : undefined}
                      disabled={addReimbursement.isPending || uploadReceipt.isPending || !reimbValue || (!reimbFile && !noReceipt)}
                      className="ml-auto flex items-center gap-1 text-xs font-bold text-white bg-[#ec008c] px-3 py-1.5 rounded-lg hover:opacity-90 disabled:opacity-50"
                    >
                      {(addReimbursement.isPending || uploadReceipt.isPending) ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />} Add
                    </button>
                  </div>
                  <label className="flex items-center gap-2 text-[11px] text-gray-500 cursor-pointer select-none">
                    <input
                      type="checkbox" checked={noReceipt}
                      onChange={(e) => { setNoReceipt(e.target.checked); if (e.target.checked) { setReimbFile(null); if (fileInputRef.current) fileInputRef.current.value = ""; } }}
                      className="rounded border-gray-300 text-[#ec008c] focus:ring-[#ec008c]"
                    />
                    I don't have a receipt for this
                  </label>
                </div>
              </div>
            )}

            {/* Rate summary — always visible when there's a non-zero rate or reimbursements */}
            {(booking.artistRate > 0 || totalReimb > 0) && (() => {
              // On a one-time booking artistRate is already the booking TOTAL, so
              // hours is context, not a multiplier (multiplying here double-counted
              // hourly bookings and inflated flat ones that merely record hours).
              // On a weekly class booking it is an HOURLY rate, so a week is
              // rate x hours — showing the bare rate read "$55.00" for a
              // 4.75-hour class day worth $261.25 (McKell, 2026-09-17).
              const hasHours = booking.hours != null && booking.hours > 0;
              const perHour = (isWeeklyClassBooking || isClassDateBooking) && hasHours;
              const baseAmount = perHour ? Number(booking.hourlyRate ?? booking.artistRate) * booking.hours : booking.artistRate;
              return (
                <div className="border-t border-gray-50 pt-4 space-y-1.5 text-sm">
                  {hasHours && (
                    <div className="flex justify-between text-gray-500 text-xs">
                      <span>Hours</span>
                      {/* unit-rate: hourlyRate first; artistRate only as the legacy-weekly fallback, where it IS the unit. */}
                      <span>{formatHours(booking.hours)} hrs{perHour ? ` × $${Number(booking.hourlyRate ?? booking.artistRate).toFixed(2)}/hr` : ""}</span>
                    </div>
                  )}
                  {perHour && totalReimb > 0 && (
                    <div className="flex justify-between text-gray-500 text-xs">
                      <span>Reimbursements</span>
                      <span>${totalReimb.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-[#111] text-base pt-1">
                    <span>{!perHour ? "Total Rate" : booking.recurringSeriesId ? "Per class day" : "Total"}</span>
                    <span>${(baseAmount + totalReimb).toFixed(2)}</span>
                  </div>
                </div>
              );
            })()}

            {/* Payment action forms — hidden when already paid */}
            {!isAlreadyPaid && (<>
              {/* Direct pay confirm */}
              {effectiveMethod === "direct" && !isDirectConfirmed && (
                <button
                  onClick={() => confirmDirectPay.mutate({ bookingId: booking.id })}
                  disabled={confirmDirectPay.isPending}
                  className="w-full py-3 rounded-xl text-sm font-bold text-white bg-[#111] hover:bg-gray-800 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {confirmDirectPay.isPending ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                  Confirm I received payment
                </button>
              )}
              {effectiveMethod === "direct" && isDirectConfirmed && (
                <div className="flex items-center gap-2 text-sm text-green-600 font-semibold">
                  <CheckCircle2 size={15} /> Confirmed received on {new Date(booking.directPayConfirmedAt).toLocaleDateString()}
                </div>
              )}

              {/* A weekly class booking is invoiced one week at a time, on the
                  Bookings page, where the rate is multiplied by the hours taught.
                  This form treats the rate as the whole total, so it billed
                  $50 + expenses instead of $50 x 4 hours (2026-09-15). */}
              {period && (
                <div className="border-t border-gray-50 pt-4">
                  {period.status === "artist_submitted" ? (
                    <div className="bg-green-50 border border-green-100 rounded-xl p-4 space-y-1.5">
                      <div className="flex items-center gap-2 text-sm text-green-700 font-semibold">
                        <CheckCircle2 size={15} /> Hours submitted{period.artistSubmittedAt ? ` on ${new Date(period.artistSubmittedAt).toLocaleDateString()}` : ""}
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-600">
                        <Clock size={12} /> Payment pending from the studio
                      </div>
                    </div>
                  ) : period.status === "skipped" ? (
                    <p className="text-xs text-gray-500">No class this week — there's nothing to submit.</p>
                  ) : !booking.periodDue ? (
                    <p className="text-xs text-gray-500">After class on {dateStr}, come back here to complete this booking and submit your hours.</p>
                  ) : connectStatus && !connectStatus.connected ? (
                    <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 space-y-2.5">
                      <p className="text-sm font-bold text-[#111]">Connect your payout account first</p>
                      <p className="text-xs text-gray-500">You need a connected Stripe account before you can submit hours — that's where the payment lands.</p>
                      <button
                        onClick={() => connectStripe.mutate({ origin: window.location.origin })}
                        disabled={connectStripe.isPending}
                        className="w-full py-2.5 rounded-xl text-xs font-bold text-white bg-[#111] hover:bg-gray-800 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                      >
                        {connectStripe.isPending ? <Loader2 size={14} className="animate-spin" /> : <Banknote size={14} />}
                        Connect to Stripe
                      </button>
                    </div>
                  ) : (
                    <button
                      onClick={() => setSubmitOpen(true)}
                      className="w-full py-3 px-4 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-[#ff7171] to-[#ec008c] hover:opacity-90 flex items-center justify-center gap-2 text-center"
                    >
                      Upload Reimbursements &amp; Complete Booking <ArrowRight size={14} className="flex-shrink-0" />
                    </button>
                  )}
                </div>
              )}
              {isWeeklyClassBooking && !period && (
                <div className="border-t border-gray-50 pt-4">
                  <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 space-y-1.5">
                    <p className="text-sm font-bold text-[#111]">Invoice this booking week by week</p>
                    <p className="text-xs text-gray-500">
                      Go to <a href="/app/bookings" className="font-semibold text-[#ec008c] hover:underline">Bookings</a> and hit
                      Submit Hours on the week you taught. You'll be paid {bookingRateLabel(booking, { side: "artist" })} for the hours you enter, plus any expenses.
                    </p>
                  </div>
                </div>
              )}

              {/* Artswrk invoice */}
              {!isWeeklyClassBooking && effectiveMethod === "artswrk" && !isInvoiceSubmitted && connectStatus && !connectStatus.connected && (
                <div className="border-t border-gray-50 pt-4">
                  <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 space-y-2.5">
                    <p className="text-sm font-bold text-[#111]">Connect your payout account first</p>
                    <p className="text-xs text-gray-500">You need a connected Stripe account before you can invoice a client — that's where the payment lands.</p>
                    <button
                      onClick={() => connectStripe.mutate({ origin: window.location.origin })}
                      disabled={connectStripe.isPending}
                      className="w-full py-2.5 rounded-xl text-xs font-bold text-white bg-[#111] hover:bg-gray-800 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {connectStripe.isPending ? <Loader2 size={14} className="animate-spin" /> : <Banknote size={14} />}
                      Connect to Stripe
                    </button>
                  </div>
                </div>
              )}
              {!isWeeklyClassBooking && effectiveMethod === "artswrk" && !isInvoiceSubmitted && connectStatus?.connected && (
                <div className="space-y-3 border-t border-gray-50 pt-4">
                  <p className="text-xs font-bold text-gray-500">Submit Invoice to Artswrk</p>
                  {isClassDateBooking ? (
                    <div className="space-y-2">
                      {/* unit-rate: hourlyRate first; artistRate only as the legacy-weekly fallback. */}
                      <p className="text-xs text-gray-600">Your agreed rate: ${Number(booking.hourlyRate ?? booking.artistRate).toFixed(2)}/hr</p>
                      <label className="block text-xs font-semibold text-gray-500" htmlFor="class-hours">Hours worked for this class</label>
                      <input id="class-hours" type="number" min="0.25" max={hoursCap} step="0.25"
                        value={classHours} onChange={(e) => setClassHours(e.target.value)}
                        className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]" />
                      {Number.isFinite(actualClassHours) && actualClassHours > hoursCap && (
                        <p className="text-xs text-red-500">That's over {hoursCap} hours — check the number before submitting.</p>
                      )}
                    </div>
                  ) : (
                    <input type="number" min="0" placeholder="Your rate for this job ($)"
                      value={artistRate} onChange={(e) => setArtistRate(e.target.value)}
                      className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]" />
                  )}
                  {earnedAmount > 0 && (
                    <div className="bg-pink-50 rounded-xl p-3 space-y-1.5 text-xs">
                      {(isClassDateBooking ? actualClassHours > 0 : booking.hours > 0) && (
                        <div className="flex justify-between text-gray-600"><span>Hours</span><span>{formatHours(isClassDateBooking ? actualClassHours : booking.hours)} hrs</span></div>
                      )}
                      <div className="flex justify-between text-gray-600"><span>Your rate</span><span>${earnedAmount.toFixed(2)}</span></div>
                      <div className="flex justify-between text-gray-600"><span>Reimbursements</span><span>${totalReimb.toFixed(2)}</span></div>
                      <div className="flex justify-between font-bold text-[#111] border-t border-pink-100 pt-1.5">
                        <span>You'll receive</span><span className="text-[#ec008c]">${(earnedAmount + totalReimb).toFixed(2)}</span>
                      </div>
                      <p className="text-[11px] text-gray-400 pt-0.5">You get your full rate — we add a small Stripe processing fee on top, billed to your client.</p>
                    </div>
                  )}
                  <textarea value={invoiceNotes} onChange={(e) => setInvoiceNotes(e.target.value)} rows={2}
                    placeholder="Additional notes (optional)"
                    className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c] resize-none"
                  />
                  <button
                    onClick={() => submitInvoice.mutate({ bookingId: booking.id, artistRate: isClassDateBooking ? undefined : earnedAmount || undefined, hours: isClassDateBooking ? actualClassHours : undefined, notes: invoiceNotes || undefined, origin: window.location.origin })}
                    disabled={submitInvoice.isPending || earnedAmount <= 0 || (isClassDateBooking && (!Number.isFinite(actualClassHours) || actualClassHours > hoursCap))}
                    className="w-full py-3 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-[#ff7171] to-[#ec008c] hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {submitInvoice.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
                    Submit Invoice to Artswrk
                  </button>
                </div>
              )}
              {effectiveMethod === "artswrk" && isInvoiceSubmitted && (
                <div className="bg-green-50 border border-green-100 rounded-xl p-4 space-y-2.5">
                  <div className="flex items-center gap-2 text-sm text-green-700 font-semibold">
                    <CheckCircle2 size={15} /> Invoice submitted on {new Date(booking.artswrkInvoiceSubmittedAt).toLocaleDateString()}
                  </div>
                  <div className="border-t border-green-100 pt-2.5 space-y-1.5 text-xs">
                    {booking.hours > 0 && (
                      <div className="flex justify-between text-gray-600"><span>Hours</span><span>{formatHours(booking.hours)} hrs</span></div>
                    )}
                    {totalReimb > 0 && (
                      <div className="flex justify-between text-gray-600"><span>Reimbursements</span><span>${totalReimb.toFixed(2)}</span></div>
                    )}
                    <div className="flex justify-between font-bold text-[#111]">
                      <span>You'll receive</span><span>${(earnedAmount + totalReimb).toFixed(2)}</span>
                    </div>
                  </div>
                  <div className={`flex items-center gap-1.5 text-xs font-semibold pt-1 ${isAlreadyPaid ? "text-green-600" : "text-amber-600"}`}>
                    {isAlreadyPaid ? <CheckCircle2 size={12} /> : <Clock size={12} />}
                    {isAlreadyPaid ? "Paid" : "Payment pending from the studio"}
                  </div>
                </div>
              )}
            </>)}

            {/* Fixing their own booking: edit the details, cancel, see what
                changed. A class date belongs to its series, so those are
                managed from the booking itself rather than per date. */}
            {!booking.period && (
              <>
                <BookingSelfServe booking={booking} side="artist" />
                <BookingHistory bookingId={booking.id} />
              </>
            )}
          </div>
        )}
      </div>
      {submitOpen && period && (
        <PeriodSubmitModal
          period={{ ...period, scheduledHours: booking.adminBooking?.hours ?? booking.hours }}
          booking={booking.adminBooking}
          onClose={() => setSubmitOpen(false)}
          onSuccess={() => {
            utils.bookingPeriods.myAdminBookings.invalidate();
            utils.artistDashboard.myConfirmations.invalidate();
            toast.success("Hours submitted — your client has been sent the invoice.");
            onBack();
          }}
        />
      )}
    </div>
  );
}

/**
 * The artist raises their own invoice for work already done.
 *
 * Clients they've worked with only — a free-text field would let anyone send a
 * payment request to any account on the platform. Everything else is theirs to
 * fill in: hours at a rate, or a flat amount for work that isn't hourly.
 *
 * "Client", never "studio": competitions, event companies and individuals book
 * artists too, and being called a studio in their own invoice is wrong.
 *
 * This creates a request for payment, never a payment. The client reviews it,
 * can adjust the hours, and approves before anything is charged.
 */
function CreateInvoiceModal({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const { data: clients, isLoading: clientsLoading } = trpc.artistDashboard.myClients.useQuery();
  const { data: connectStatus } = trpc.artistDashboard.stripeConnectStatus.useQuery();
  const connectStripe = trpc.artistDashboard.createStripeConnectUrl.useMutation({
    onSuccess: ({ url }) => { window.location.href = url; },
    onError: (e: any) => toast.error(e.message || "Couldn't start Stripe connect"),
  });

  const [clientUserId, setClientUserId] = useState<string>("");
  const [rateType, setRateType] = useState<"hourly" | "flat">("hourly");
  const [hours, setHours] = useState("");
  const [hourlyRate, setHourlyRate] = useState("");
  const [flatRate, setFlatRate] = useState("");
  const today = new Date().toISOString().slice(0, 10);
  const [workDate, setWorkDate] = useState(today);
  const [description, setDescription] = useState("");
  const [notes, setNotes] = useState("");

  const client = (clients ?? []).find((x: any) => String(x.clientUserId) === clientUserId);
  // Prefill with what this client last paid them per hour, so the common case
  // is pick client, type hours, send.
  useEffect(() => {
    if (client?.lastHourlyRate != null && !hourlyRate) setHourlyRate(String(client.lastHourlyRate));
  }, [client?.clientUserId]);

  const create = trpc.artistDashboard.createInvoice.useMutation({
    onSuccess: (res: any) => {
      toast.success(`Invoice sent — ${client?.name ?? "your client"} has been emailed a payment link for $${res.total.toFixed(2)}.`);
      onSuccess();
      onClose();
    },
    onError: (e: any) => toast.error(e.message || "Couldn't create that invoice"),
  });

  const money = bookingMoney(
    rateType === "hourly"
      ? { rateType: "hourly", hourlyRate: parseFloat(hourlyRate) || 0, hours: parseFloat(hours) || 0 }
      : { rateType: "flat", flatRate: parseFloat(flatRate) || 0 },
  );
  const notConnected = connectStatus && !connectStatus.connected;
  const ready = !!clientUserId && description.trim().length >= 3 && money.base > 0 && !notConnected;

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4 my-8">
        <div>
          <h2 className="text-lg font-black text-[#111]">Create an invoice</h2>
          <p className="text-sm text-gray-500">Bill a client you've worked with for time you've already put in.</p>
        </div>

        {notConnected ? (
          <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 space-y-2.5">
            <p className="text-sm font-bold text-[#111]">Connect your payout account first</p>
            <p className="text-xs text-gray-500">You need a connected Stripe account before you can invoice a client — that's where the payment lands.</p>
            <button
              onClick={() => connectStripe.mutate({ origin: window.location.origin })}
              disabled={connectStripe.isPending}
              className="w-full py-2.5 rounded-xl text-xs font-bold text-white bg-[#111] hover:bg-gray-800 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {connectStripe.isPending ? <Loader2 size={14} className="animate-spin" /> : <Banknote size={14} />}
              Connect to Stripe
            </button>
          </div>
        ) : (
          <>
            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-client">Client *</label>
              <select
                id="inv-client" value={clientUserId} onChange={e => setClientUserId(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm bg-white focus:outline-none focus:border-[#ec008c]"
              >
                <option value="">{clientsLoading ? "Loading…" : "Choose a client"}</option>
                {(clients ?? []).map((x: any) => (
                  <option key={x.clientUserId} value={String(x.clientUserId)}>{x.name}</option>
                ))}
              </select>
              {!clientsLoading && (clients ?? []).length === 0 && (
                <p className="text-xs text-gray-500 mt-1">You can invoice a client once you've had a booking with them.</p>
              )}
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-date">Invoice Date *</label>
              <input
                id="inv-date" type="date" value={workDate} max={today} onChange={e => setWorkDate(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-desc">What was the work? *</label>
              <textarea
                id="inv-desc" value={description} onChange={e => setDescription(e.target.value)} rows={3}
                placeholder={"e.g. Admin support, Sept 29 – Oct 4\n  9/29  8:00–9:00 (1.0)\n  10/1  12:00–2:00 (2.0)"}
                className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c] resize-none"
              />
              <p className="text-[11px] text-gray-400 mt-1">Your client sees this on the invoice — break out the hours if it covers more than one day.</p>
            </div>

            <div className="flex gap-2">
              {(["hourly", "flat"] as const).map(t => (
                <button
                  key={t} type="button" onClick={() => setRateType(t)}
                  className={`px-4 py-1.5 rounded-full text-xs font-semibold transition-all ${rateType === t ? "bg-[#111] text-white" : "bg-gray-100 text-gray-500 hover:text-[#111]"}`}
                >
                  {t === "hourly" ? "Hourly" : "Flat amount"}
                </button>
              ))}
            </div>

            {rateType === "hourly" ? (
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-hours">Hours *</label>
                  <input
                    id="inv-hours" type="number" min="0.25" max="500" step="0.25" value={hours}
                    onChange={e => setHours(e.target.value)} placeholder="e.g. 4.5"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]"
                  />
                </div>
                <div className="flex-1">
                  <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-rate">Your rate / hr *</label>
                  <input
                    id="inv-rate" type="number" min="1" max="1000" step="0.01" value={hourlyRate}
                    onChange={e => setHourlyRate(e.target.value)} placeholder="$"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]"
                  />
                </div>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-semibold text-gray-600 mb-1" htmlFor="inv-flat">Amount *</label>
                <input
                  id="inv-flat" type="number" min="1" step="0.01" value={flatRate}
                  onChange={e => setFlatRate(e.target.value)} placeholder="$"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c]"
                />
              </div>
            )}

            {money.base > 0 && (
              <div className="bg-pink-50 rounded-xl p-3 space-y-1.5 text-xs">
                {rateType === "hourly" && (
                  <div className="flex justify-between text-gray-600">
                    <span>{formatHours(hours)} hrs × ${(parseFloat(hourlyRate) || 0).toFixed(2)}/hr</span>
                    <span>${money.base.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-[#111] border-t border-pink-100 pt-1.5">
                  <span>You'll receive</span><span className="text-[#ec008c]">${money.artistTotal.toFixed(2)}</span>
                </div>
                <p className="text-[11px] text-gray-400">
                  You get your full rate — your client is billed ${money.clientTotal.toFixed(2)}, which adds a ${money.processingFee.toFixed(2)} processing fee.
                </p>
              </div>
            )}

            <textarea
              value={notes} onChange={e => setNotes(e.target.value)} rows={2}
              placeholder="Note for your client (optional)"
              className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c] resize-none"
            />

            <div className="p-3 bg-blue-50 rounded-xl text-xs text-blue-700">
              This emails {client?.name ?? "your client"} a link to review and pay. They approve it before anything is charged.
            </div>
          </>
        )}

        <div className="flex gap-3">
          <button onClick={onClose} className="px-4 py-2.5 rounded-xl border border-gray-200 text-sm font-semibold text-gray-600 hover:bg-gray-50 transition-colors">Cancel</button>
          <button
            onClick={() => create.mutate({
              clientUserId: Number(clientUserId),
              rateType,
              hourlyRate: rateType === "hourly" ? parseFloat(hourlyRate) : undefined,
              hours: rateType === "hourly" ? parseFloat(hours) : undefined,
              flatRate: rateType === "flat" ? parseFloat(flatRate) : undefined,
              workDate,
              description: description.trim(),
              notes: notes.trim() || undefined,
              origin: window.location.origin,
            })}
            disabled={!ready || create.isPending}
            className="flex-1 py-2.5 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-[#ff7171] to-[#ec008c] hover:opacity-90 disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {create.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
            Send invoice
          </button>
        </div>
      </div>
    </div>
  );
}

function BookingsTab() {
  // Weekly class bookings list one row per class date — the way artists saw
  // them in Bubble — instead of one booking with a table of billing periods.
  const { rows: confirmations, isLoading } = useArtistBookingRows();
  const [filter, setFilter] = useState<BookingFilter>("all");
  const [selected, setSelected] = useState<any | null>(null);
  const [invoiceOpen, setInvoiceOpen] = useState(false);
  const utils = trpc.useUtils();
  const search = useSearch();

  // Deep-link support: /app/bookings?open=<bookingId> auto-opens that booking's
  // detail view (used by the dashboard's "Upcoming booking" task).
  // Open each link once — otherwise "Back" from a deep-linked booking reopens it.
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(search);
    const openId = params.get("open");
    const weekId = params.get("week");
    if (!openId || confirmations.length === 0 || openedFor.current === search) return;
    // A weekly booking has a row per week: the week asked for, else the one needing hours, else the next class.
    const matches = confirmations.filter((b: any) => String(b.id) === openId);
    const match = (weekId ? matches.find((b: any) => String(b.period?.id) === weekId) : undefined)
      ?? matches.find((b: any) => b.periodDue) ?? matches.find((b: any) => isUpcoming(b)) ?? matches[0];
    if (match) { openedFor.current = search; setSelected(match); }
  }, [search, confirmations]);

  if (selected) return <BookingDetail booking={selected} onBack={() => setSelected(null)} />;

  if (isLoading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 size={24} className="animate-spin text-gray-300" />
      </div>
    );
  }

  // Worked but not yet completed — the only bookings standing between the
  // artist and being paid, and the only ones they have to do anything about.
  const actionable = confirmations.filter((b: any) => needsArtistAction(b));
  const filtered = confirmations.filter((b: any) => {
    if (filter === "action") return needsArtistAction(b);
    if (filter === "upcoming") return isUpcoming(b);
    if (filter === "completed") return !isUpcoming(b);
    return true;
  });
  // Anything taught but not yet completed comes first — that is the only thing
  // standing between the artist and being paid, and it was sorting into the
  // middle of the list by date. Then the next gig, then history newest first.
  const ordered = filter === "completed"
    ? [...filtered].sort((a: any, b: any) => (listDate(b)?.getTime() ?? 0) - (listDate(a)?.getTime() ?? 0))
    : sortArtistBookings(filtered);
  filtered.length = 0;
  filtered.push(...ordered);

  // Group by date string
  const groups: { label: string; items: any[] }[] = [];
  for (const b of filtered) {
    const filed = listDate(b);
    const label = filed
      ? filed.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })
      : "Unknown date";
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(b);
    else groups.push({ label, items: [b] });
  }

  const tabs: { key: BookingFilter; label: string }[] = [
    { key: "all", label: "All" },
    ...(actionable.length > 0 ? [{ key: "action" as BookingFilter, label: `To complete (${actionable.length})` }] : []),
    { key: "upcoming", label: "Upcoming" },
    { key: "completed", label: "Completed" },
  ];

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-[#111]">Bookings</h1>
        {/* Work that never came through a job posting still has to be billed —
            this is how an artist invoices a client for it. */}
        <button
          type="button"
          onClick={() => setInvoiceOpen(true)}
          className="flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold text-white bg-[#111] hover:opacity-80 transition-opacity flex-shrink-0"
        >
          <Plus size={13} /> Create invoice
        </button>
      </div>

      {/* The prompt that gets them paid. These rows also sort to the top of the
          list, but on a long list the artist had no way to tell they were
          waiting on anything at all. */}
      {actionable.length > 0 && filter !== "action" && (
        <button
          type="button"
          onClick={() => setFilter("action")}
          className="w-full flex items-center gap-3 p-4 rounded-2xl bg-amber-50 border border-amber-200 text-left hover:bg-amber-100 transition-colors"
        >
          <Clock size={18} className="text-amber-600 flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-bold text-[#111]">
              {actionable.length === 1
                ? "1 booking is waiting on you"
                : `${actionable.length} bookings are waiting on you`}
            </p>
            <p className="text-xs text-gray-600 mt-0.5">
              Complete {actionable.length === 1 ? "it" : "them"} and submit your hours to get paid.
            </p>
          </div>
          <ChevronRight size={16} className="text-amber-600 flex-shrink-0" />
        </button>
      )}

      {/* Filter tabs */}
      <div className="flex gap-2 flex-wrap">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setFilter(t.key)}
            className={`px-4 py-1.5 rounded-full text-sm font-semibold transition-all ${filter === t.key ? "bg-[#111] text-white" : "text-gray-500 hover:text-[#111]"}`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 p-10 text-center">
          <Calendar size={36} className="mx-auto text-gray-300 mb-3" />
          <p className="text-sm font-semibold text-gray-700 mb-1">No bookings yet</p>
          <p className="text-sm text-gray-500 mb-4">When a client confirms you for a job, it will appear here.</p>
          <a href="/app/jobs" className="inline-flex items-center px-4 py-2 rounded-full text-xs font-semibold text-white bg-[#111] hover:opacity-80">Browse jobs →</a>
        </div>
      ) : (
        <div className="space-y-5">
          {groups.map((g) => (
            <div key={g.label}>
              <p className="text-xs font-semibold text-gray-400 mb-2 px-1">{g.label}</p>
              <div className="space-y-2">
                {g.items.map((b: any) => (
                  <BookingRow key={b.key ?? b.id} booking={b} onClick={() => setSelected(b)} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {invoiceOpen && (
        <CreateInvoiceModal
          onClose={() => setInvoiceOpen(false)}
          onSuccess={() => {
            utils.artistDashboard.myConfirmations.invalidate();
            utils.bookingPeriods.myAdminBookings.invalidate();
          }}
        />
      )}
    </div>
  );
}

// ─── Legacy ConfirmationCard (kept for reference, no longer rendered) ─────────
function ConfirmationCard({ booking }: { booking: any }) {
  const utils = trpc.useUtils();
  const [expanded, setExpanded] = useState(false);
  const [reimbNote, setReimbNote] = useState("");
  const [reimbValue, setReimbValue] = useState("");
  const [reimbFile, setReimbFile] = useState<File | null>(null);
  const [invoiceNotes, setInvoiceNotes] = useState("");
  const [artistRate, setArtistRate] = useState(booking.artistRate?.toString() ?? "");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const addReimbursement = trpc.artistDashboard.addReimbursement.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
      utils.artistDashboard.getReimbursements.invalidate({ bookingId: booking.id });
      setReimbNote("");
      setReimbValue("");
      setReimbFile(null);
    },
    onError: (e: any) => alert(e.message || "Failed to add reimbursement"),
  });

  const uploadReceipt = trpc.artistDashboard.uploadReimbursementReceipt.useMutation();

  const submitInvoice = trpc.artistDashboard.submitArtswrkInvoice.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
      alert("Invoice submitted! Artswrk will send the invoice to the studio.");
    },
    onError: (e: any) => alert(e.message || "Failed to submit invoice"),
  });

  const confirmDirectPay = trpc.artistDashboard.confirmDirectPayment.useMutation({
    onSuccess: () => {
      utils.artistDashboard.myConfirmations.invalidate();
    },
    onError: (e: any) => alert(e.message || "Failed to confirm payment"),
  });

  const { data: reimbursements } = trpc.artistDashboard.getReimbursements.useQuery(
    { bookingId: booking.id },
    { enabled: expanded && booking.paymentMethod === "artswrk" }
  );

  const studioName = booking.clientCompanyName ?? booking.clientFirstName ?? `Client #${booking.clientUserId}`;
  const jobTitle = (booking.jobDescription ?? booking.description ?? "").split("\n")[0].slice(0, 60)
    || (booking.jobId ? `Job #${booking.jobId}` : "Booking");
  const isArtswrk = booking.paymentMethod === "artswrk";
  const isDirect = booking.paymentMethod === "direct";
  const isInvoiceSubmitted = !!booking.artswrkInvoiceSubmittedAt;
  const isDirectConfirmed = !!booking.directPayConfirmedAt;

  async function handleAddReimbursement() {
    if (!reimbValue || isNaN(parseFloat(reimbValue))) return;
    let fileUrl: string | undefined;
    if (reimbFile) {
      const reader = new FileReader();
      const base64 = await new Promise<string>((resolve) => {
        reader.onload = (e) => resolve((e.target?.result as string).split(",")[1]);
        reader.readAsDataURL(reimbFile);
      });
      const res = await uploadReceipt.mutateAsync({
        fileName: reimbFile.name,
        fileBase64: base64,
        mimeType: reimbFile.type,
      });
      fileUrl = res.url;
    }
    if (!fileUrl) return; // a receipt is required — the server rejects expenses without one
    addReimbursement.mutate({
      bookingId: booking.id,
      value: parseFloat(reimbValue),
      note: reimbNote || undefined,
      fileUrl,
    });
  }

  const totalReimb = (reimbursements ?? []).reduce((s: number, r: any) => s + (r.value ?? 0), 0);
  const rate = parseFloat(artistRate) || 0;
  // `rate` is bookings.artistRate, which is ALREADY the total for the booking
  // (Bubble stored $50/hr × 5 hrs as 250, and native confirms now do the same).
  // Multiplying by hours here double-counted every hourly booking, and because
  // "hourly" was inferred from `hours` being set at all, it also multiplied 365
  // FLAT-rate bookings that happen to record hours. Never multiply.
  const earnedAmount = rate;
  const processingFee = processingFeeFor(earnedAmount + totalReimb);
  const invoiceTotal = earnedAmount + totalReimb + processingFee;

  return (
    <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="p-4 flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#ff7171] to-[#ec008c] flex items-center justify-center text-white font-black text-sm flex-shrink-0">
            {(studioName[0] || "?").toUpperCase()}
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold text-[#111] truncate">{jobTitle}</p>
            <p className="text-xs text-gray-400">{studioName}</p>
            {booking.jobLocation && (
              <p className="text-xs text-gray-400 flex items-center gap-1 mt-0.5">
                <MapPin size={9} /> {booking.jobLocation}
              </p>
            )}
          </div>
        </div>
        <div className="flex flex-col items-end gap-1.5 flex-shrink-0">
          <span className="flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-50 text-green-600">
            <UserCheck size={9} /> Confirmed
          </span>
          {isArtswrk && (
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-pink-50 text-[#ec008c]">
              Invoice via Artswrk
            </span>
          )}
          {isDirect && (
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
              Direct Payment
            </span>
          )}
        </div>
      </div>

      {/* Direct pay flow */}
      {isDirect && (
        <div className="border-t border-gray-50 px-4 py-3">
          {isDirectConfirmed ? (
            <div className="flex items-center gap-2 text-sm text-green-600 font-semibold">
              <CheckCircle2 size={15} /> Payment confirmed on {new Date(booking.directPayConfirmedAt).toLocaleDateString()}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-gray-500">Did you receive payment from {studioName} for this job?</p>
              <button
                onClick={() => confirmDirectPay.mutate({ bookingId: booking.id })}
                disabled={confirmDirectPay.isPending}
                className="flex items-center gap-1.5 text-xs font-bold text-white bg-[#111] px-3 py-2 rounded-lg hover:bg-gray-800 transition-colors whitespace-nowrap"
              >
                {confirmDirectPay.isPending ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                Yes, I got paid
              </button>
            </div>
          )}
        </div>
      )}

      {/* Weekly classes are invoiced per week on the Bookings page — this flat
          form ignores hours, so it must never be offered for them. */}
      {isArtswrk && booking.isAdminBooking && booking.isRecurring && (
        <div className="border-t border-gray-50 px-4 py-3">
          <p className="text-xs text-gray-500">
            Invoice this one week by week from <a href="/app/bookings" className="font-semibold text-[#ec008c] hover:underline">Bookings</a> — hit Submit Hours on the week you taught.
          </p>
        </div>
      )}

      {/* Artswrk invoice flow */}
      {isArtswrk && !(booking.isAdminBooking && booking.isRecurring) && (
        <div className="border-t border-gray-50">
          {isInvoiceSubmitted ? (
            <div className="px-4 py-3 flex items-center gap-2 text-sm text-green-600 font-semibold">
              <CheckCircle2 size={15} /> Invoice submitted to Artswrk on {new Date(booking.artswrkInvoiceSubmittedAt).toLocaleDateString()}
            </div>
          ) : (
            <>
              <button
                onClick={() => setExpanded(!expanded)}
                className="w-full px-4 py-3 flex items-center justify-between text-sm font-semibold text-[#ec008c] hover:bg-pink-50 transition-colors"
              >
                <span className="flex items-center gap-2">
                  <FileText size={14} /> Submit Invoice to Artswrk
                </span>
                <ChevronRight size={14} className={`transition-transform ${expanded ? "rotate-90" : ""}`} />
              </button>

              {expanded && (
                <div className="px-4 pb-4 space-y-4">
                  {/* Artist rate */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-500 mb-1">Your Rate for This Job ($)</label>
                    <input
                      type="number"
                      min="0"
                      value={artistRate}
                      onChange={(e) => setArtistRate(e.target.value)}
                      placeholder="e.g. 150"
                      className="w-full px-3 py-2 rounded-lg border border-gray-200 text-sm focus:outline-none focus:border-[#ec008c] transition-colors"
                    />
                  </div>

                  {/* Reimbursements */}
                  <div>
                    <p className="text-xs font-semibold text-gray-500 mb-2">Reimbursements (optional)</p>
                    {(reimbursements ?? []).length > 0 && (
                      <div className="space-y-1.5 mb-3">
                        {(reimbursements ?? []).map((r: any) => (
                          <div key={r.id} className="flex items-center justify-between text-xs bg-gray-50 rounded-lg px-3 py-2">
                            <span className="text-gray-600">{r.note || "Expense"}</span>
                            <div className="flex items-center gap-2">
                              {r.fileUrl && (
                                <a href={r.fileUrl} target="_blank" rel="noopener noreferrer" className="text-blue-500 hover:underline">
                                  <FileText size={11} />
                                </a>
                              )}
                              <span className="font-semibold text-[#111]">${r.value}</span>
                            </div>
                          </div>
                        ))}
                        <div className="text-xs text-gray-400 text-right">Total reimbursements: ${totalReimb}</div>
                      </div>
                    )}

                    {/* Add reimbursement */}
                    <div className="bg-gray-50 rounded-xl p-3 space-y-2">
                      <div className="flex gap-2">
                        <input
                          type="text"
                          placeholder="Description (e.g. Gas, Parking)"
                          value={reimbNote}
                          onChange={(e) => setReimbNote(e.target.value)}
                          className="flex-1 px-3 py-2 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c]"
                        />
                        <input
                          type="number"
                          min="0"
                          placeholder="$"
                          value={reimbValue}
                          onChange={(e) => setReimbValue(e.target.value)}
                          className="w-20 px-3 py-2 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c]"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => fileInputRef.current?.click()}
                          className="flex items-center gap-1 text-xs text-gray-500 hover:text-[#ec008c] transition-colors"
                        >
                          <Upload size={12} /> {reimbFile ? reimbFile.name.slice(0, 20) : "Attach receipt"}
                        </button>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept="image/*,application/pdf"
                          className="hidden"
                          onChange={(e) => setReimbFile(e.target.files?.[0] ?? null)}
                        />
                        <button
                          onClick={handleAddReimbursement}
                          disabled={addReimbursement.isPending || uploadReceipt.isPending || !reimbValue}
                          className="ml-auto flex items-center gap-1 text-xs font-bold text-white bg-[#ec008c] px-3 py-1.5 rounded-lg hover:opacity-90 transition-opacity disabled:opacity-50"
                        >
                          {(addReimbursement.isPending || uploadReceipt.isPending) ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
                          Add
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Invoice summary */}
                  <div className="bg-pink-50 rounded-xl p-3 space-y-1.5 text-xs">
                    <p className="font-semibold text-[#111] mb-2">Invoice Summary</p>
                    {booking.hours > 0 && (
                      <div className="flex justify-between text-gray-600">
                        <span>Hours</span><span>{formatHours(booking.hours)} hrs</span>
                      </div>
                    )}
                    <div className="flex justify-between text-gray-600">
                      <span>Your rate</span><span>${earnedAmount.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between text-gray-600">
                      <span>Reimbursements</span><span>${totalReimb.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between font-bold text-[#111] border-t border-pink-100 pt-1.5 mt-1.5">
                      <span>You'll receive</span><span className="text-[#ec008c]">${(earnedAmount + totalReimb).toFixed(2)}</span>
                    </div>
                    <p className="text-[11px] text-gray-400 pt-0.5">You get your full rate — we add a small Stripe processing fee on top, billed to your client.</p>
                  </div>

                  {/* Notes */}
                  <div>
                    <label className="block text-xs font-semibold text-gray-500 mb-1">Additional Notes (optional)</label>
                    <textarea
                      value={invoiceNotes}
                      onChange={(e) => setInvoiceNotes(e.target.value)}
                      rows={2}
                      placeholder="Any notes for Artswrk..."
                      className="w-full px-3 py-2 rounded-lg border border-gray-200 text-xs focus:outline-none focus:border-[#ec008c] resize-none"
                    />
                  </div>

                  <button
                    onClick={() => submitInvoice.mutate({
                      bookingId: booking.id,
                      artistRate: earnedAmount || undefined,
                      notes: invoiceNotes || undefined,
                      origin: window.location.origin,
                    })}
                    disabled={submitInvoice.isPending || rate <= 0}
                    className="w-full py-3 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-[#ff7171] to-[#ec008c] hover:opacity-90 transition-opacity disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {submitInvoice.isPending ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
                    Submit Invoice to Artswrk
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ConfirmationsTab() {
  const { data, isLoading } = trpc.artistDashboard.myConfirmations.useQuery();

  if (isLoading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 size={24} className="animate-spin text-gray-300" />
      </div>
    );
  }

  const confirmations = data ?? [];

  return (
    <div className="space-y-4">
      <h2 className="text-xl font-semibold text-[#111]">Confirmations</h2>
      <p className="text-sm text-gray-400">
        Jobs you have been confirmed for. Manage payment and reimbursements here.
      </p>

      {confirmations.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 p-10 text-center">
          <UserCheck size={36} className="mx-auto text-gray-300 mb-3" />
          <p className="text-sm font-semibold text-gray-700 mb-1">No confirmations yet</p>
          <p className="text-sm text-gray-500 mb-4">When a client confirms you for a job, it will appear here.</p>
          <a href="/app/jobs" className="inline-flex items-center px-4 py-2 rounded-full text-xs font-semibold text-white bg-[#111] hover:opacity-80 transition-opacity">
            Browse jobs →
          </a>
        </div>
      ) : (
        <div className="space-y-3">
          {confirmations.map((b: any) => (
            <ConfirmationCard key={b.id} booking={b} />
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Payments / Wallet Tab ─────────────────────────────────────────────────────

function PaymentsTab() {
  const { data: user } = trpc.auth.me.useQuery();
  const { data: wallet, isLoading } = trpc.artistDashboard.walletData.useQuery();
  const stripeLink = trpc.artistDashboard.stripeLoginLink.useMutation();
  const { data: benefitsData } = trpc.benefits.list.useQuery({ audienceType: "Artist" });

  const handleStripeClick = async () => {
    try {
      const { url } = await stripeLink.mutateAsync();
      window.open(url, "_blank");
    } catch {
      // Fall back to generic Stripe dashboard if login link fails (Standard accounts)
      window.open("https://dashboard.stripe.com/", "_blank");
    }
  };

  const firstName = (user as any)?.firstName || (user as any)?.name?.split(" ")[0] || "Artist";
  const lastName = (user as any)?.lastName || (user as any)?.name?.split(" ").slice(-1)[0] || "";
  const initials = `${firstName[0] ?? ""}${lastName[0] ?? ""}`.toUpperCase();

  const totalEarned = wallet?.totalEarned ?? 0;
  const totalReimb = wallet?.totalReimbursements ?? 0;
  const transactions = wallet?.transactions ?? [];

  return (
    <div className="space-y-5">
      <h1 className="text-xl font-bold text-[#111]">Payments</h1>

      <div className="flex flex-col lg:flex-row gap-5">
        {/* Left column */}
        <div className="flex flex-col gap-4 lg:w-64 flex-shrink-0">
          {/* Earnings card */}
          <div className="rounded-2xl p-5 text-white" style={{ background: "linear-gradient(135deg, #e94e77 0%, #c33c6d 60%, #a02058 100%)" }}>
            <div className="flex justify-end mb-6">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-white/80">
                <DollarSign size={13} /> USD
              </div>
            </div>
            {isLoading ? (
              <div className="h-8 w-32 bg-white/20 rounded-lg animate-pulse mb-2" />
            ) : (
              <p className="text-3xl font-bold tracking-tight">${totalEarned.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
            )}
            <p className="text-xs text-white/70 uppercase tracking-wider mt-1">Earned on Artswrk</p>
            {totalReimb > 0 && (
              <p className="text-xs text-white/80 mt-0.5">
                <span className="font-bold">REIMBURSEMENTS</span> ${totalReimb.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </p>
            )}
            <p className="text-xs text-white/60 mt-4 uppercase tracking-wider">
              Paid to <span className="font-bold text-white">{firstName.toUpperCase()} {lastName[0] ? `${lastName[0].toUpperCase()}.` : ""}</span>
            </p>
          </div>

          {/* View Stripe Dashboard */}
          <button
            onClick={handleStripeClick}
            disabled={stripeLink.isPending}
            className="w-full flex items-center gap-3 p-4 bg-white rounded-2xl border border-gray-100 hover:border-gray-200 hover:shadow-sm transition-all text-left"
          >
            <div className="w-10 h-10 rounded-xl bg-pink-50 flex items-center justify-center flex-shrink-0">
              <CreditCard size={18} className="text-[#ec008c]" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold text-[#111]">View Stripe Dashboard</p>
              <p className="text-xs text-gray-400 mt-0.5">View Pending Payments, Payouts & More</p>
            </div>
            {stripeLink.isPending ? <Loader2 size={16} className="text-gray-400 animate-spin flex-shrink-0" /> : <ChevronRight size={16} className="text-gray-400 flex-shrink-0" />}
          </button>

          {/* Benefits Portal */}
          {(benefitsData?.benefits?.length ?? 0) > 0 && (
            <a
              href="/app/benefits"
              className="w-full flex items-center gap-3 p-4 bg-white rounded-2xl border border-gray-100 hover:border-gray-200 hover:shadow-sm transition-all"
            >
              <div className="w-10 h-10 rounded-xl bg-purple-50 flex items-center justify-center flex-shrink-0">
                <Sparkles size={18} className="text-purple-500" />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-[#111]">Benefits Portal</p>
                <p className="text-xs text-gray-400 mt-0.5">Put your earnings towards health insurance & sick pay</p>
              </div>
              <ChevronRight size={16} className="text-gray-400 flex-shrink-0" />
            </a>
          )}
        </div>

        {/* Right column — transactions */}
        <div className="flex-1 bg-white rounded-2xl border border-gray-100">
          <div className="px-5 py-4 border-b border-gray-50">
            <h3 className="text-base font-bold text-[#111]">Recent Transactions</h3>
          </div>
          {isLoading ? (
            <div className="divide-y divide-gray-50">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="flex items-center gap-3 px-5 py-4">
                  <div className="w-9 h-9 rounded-xl bg-gray-100 animate-pulse flex-shrink-0" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3 bg-gray-100 rounded animate-pulse w-40" />
                    <div className="h-2.5 bg-gray-100 rounded animate-pulse w-24" />
                  </div>
                  <div className="h-3 bg-gray-100 rounded animate-pulse w-16" />
                </div>
              ))}
            </div>
          ) : transactions.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <CreditCard size={32} className="text-gray-200 mb-3" />
              <p className="text-sm text-gray-400">No paid bookings yet</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-50 max-h-[600px] overflow-y-auto">
              {transactions.map((tx: any) => (
                <div key={tx.id} className="flex items-center gap-3 px-5 py-4">
                  <div className="w-9 h-9 rounded-xl bg-pink-50 flex items-center justify-center flex-shrink-0">
                    <CreditCard size={15} className="text-[#ec008c]" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-[#111] truncate">{tx.clientName}</p>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {tx.date ? new Date(tx.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}
                    </p>
                  </div>
                  <p className="text-sm font-bold text-green-600 flex-shrink-0">
                    +${(tx.amount ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}



// ─── Profile Tab ─────────────────────────────────────────────────────────────────

function ProfileTab({ user }: { user: any }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 p-6">
      <div className="flex items-start gap-5 mb-6">
        <StudioAvatar name={user?.name || "Artist"} logo={user?.profilePicture} size="lg" />
        <div className="flex-1">
          <h2 className="text-xl font-semibold text-[#111]">{user?.name || "Your Name"}</h2>
          <p className="text-sm text-gray-500 mt-0.5">{user?.email}</p>
          {user?.bio && (
            <p className="text-sm text-gray-600 mt-3 leading-relaxed line-clamp-4">{user.bio}</p>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="p-4 bg-gray-50 rounded-xl">
          <p className="text-xs text-gray-500 mb-1">Location</p>
          <p className="text-sm font-semibold text-[#111]">{user?.location || "Not set"}</p>
        </div>
        <div className="p-4 bg-gray-50 rounded-xl">
          <p className="text-xs text-gray-500 mb-1">Artist Type</p>
          <p className="text-sm font-semibold text-[#111]">{user?.masterArtistTypes || "Not set"}</p>
        </div>
        <div className="p-4 bg-gray-50 rounded-xl">
          <p className="text-xs text-gray-500 mb-1">Instagram</p>
          <p className="text-sm font-semibold text-[#111]">{user?.instagram || "Not set"}</p>
        </div>
        <div className="p-4 bg-gray-50 rounded-xl">
          <p className="text-xs text-gray-500 mb-1">Website</p>
          <p className="text-sm font-semibold text-[#111]">{user?.website || "Not set"}</p>
        </div>
      </div>
      <button className="mt-4 w-full py-2.5 rounded-xl text-sm font-semibold text-white artist-grad-bg hover:opacity-90 transition-opacity">
        Edit Profile
      </button>
    </div>
  );
}

// ─── PRO Jobs Tab ─────────────────────────────────────────────────────────────

function ProJobsTab() {
  // Both CTAs below used to hard-navigate to /app/settings, where you had to
  // find the upgrade button all over again.
  const { start: startUpgrade, pending: upgradePending } = useUpgrade();
  const onGoToSettings = () => startUpgrade({ audience: "artist", returnPath: "/app/pro-jobs" });
  const { data: planData, isLoading: planLoading } = trpc.artistSubscription.getCurrentPlan.useQuery();
  const { data: pricingData } = trpc.artistSubscription.getPricing.useQuery();
  const { data: proJobsData, isLoading: proJobsLoading } = trpc.artistDashboard.getProJobsFeed.useQuery({ limit: 50 });
  const { data: proApplicationsData } = trpc.artistDashboard.getProApplications.useQuery();
  const appliedProJobIds = new Set((proApplicationsData as any[] ?? []).map((a: any) => a.premiumJobId).filter(Boolean));
  const isPro = planData?.plan === "pro";

  // PRO upsell card for free and basic users
  if (!planLoading && !isPro) {
    const proAnnualPrice = pricingData?.pro?.annual?.dollars ?? null;
    const proTrialDays = pricingData?.pro?.trialDays ?? 0;
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-bold text-[#111] flex items-center gap-2">
            PRO Jobs <span className="text-xs font-semibold bg-pink-50 text-[#ec008c] px-1.5 py-0.5 rounded">⭐️</span>
          </h1>
        </div>

        {/* Upsell card */}
        <div className="rounded-2xl border-2 border-pink-200 bg-gradient-to-br from-pink-50 to-fuchsia-50 p-6">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-pink-50 flex items-center justify-center flex-shrink-0">
              <Star size={22} className="text-[#ec008c] fill-[#ec008c]" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-base font-semibold text-[#111]">Unlock PRO Jobs</p>
              <p className="text-sm text-gray-600 mt-1 leading-relaxed">
                PRO jobs are exclusive listings from top companies — competitions, touring productions, and enterprise studios. Upgrade to PRO to apply to all of them.
              </p>
              <ul className="mt-3 space-y-1.5">
                {["Access enterprise & competition jobs", "Priority placement in search results", "Profile boost & featured badge", "Advanced application analytics"].map(f => (
                  <li key={f} className="flex items-center gap-2 text-sm text-gray-700">
                    <CheckCircle2 size={13} className="text-[#ec008c] flex-shrink-0" />
                    {f}
                  </li>
                ))}
              </ul>
              <div className="mt-5 flex items-center gap-3">
                <button
                  onClick={onGoToSettings}
                  className="flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold text-white transition-opacity hover:opacity-90 artist-grad-bg"
                >
                  <Sparkles size={15} />
                  {proTrialDays > 0
                    ? `Start ${proTrialDays}-Day Free Trial`
                    : proAnnualPrice
                      ? `Unlock PRO — ${proAnnualPrice}/yr`
                      : "Unlock PRO"}
                  <ArrowRight size={14} />
                </button>
              </div>
              {proAnnualPrice && (
                <p className="text-xs text-gray-400 mt-2">
                  {proTrialDays > 0
                    ? `Then ${proAnnualPrice}/year — cancel anytime during your trial`
                    : `${proAnnualPrice}/year unlock`}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Blurred teaser of PRO jobs — real data, not fabricated listings */}
        {!!proJobsData?.length && (
          <div className="relative">
            <div className="bg-white rounded-2xl border border-gray-100 divide-y divide-gray-50 overflow-hidden">
              {proJobsData.slice(0, 5).map((job: any) => (
                <div key={job.id} className="flex items-center justify-between p-4 select-none">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#111] blur-sm">{job.serviceType || job.title || "PRO Job"}</p>
                    <p className="text-xs text-gray-500 blur-sm">{job.companyName || job.company || ""}</p>
                    <p className="text-xs text-gray-400 flex items-center gap-1 mt-0.5 blur-sm">
                      <MapPin size={10} /> {job.workFromAnywhere ? "Work From Anywhere" : (formatLocation(job.location) ?? "Work From Anywhere")}
                    </p>
                  </div>
                  <button
                    onClick={onGoToSettings}
                    className="flex-shrink-0 text-xs font-semibold text-[#ec008c] bg-amber-50 border border-pink-200 px-3 py-1.5 rounded-full hover:bg-pink-50 transition-colors flex items-center gap-1"
                  >
                    <Star size={11} className="fill-[#ec008c]" /> PRO Only
                  </button>
                </div>
              ))}
            </div>
            {/* Gradient fade at bottom */}
            <div className="absolute bottom-0 left-0 right-0 h-20 bg-gradient-to-t from-gray-50 to-transparent rounded-b-2xl pointer-events-none" />
            <p className="text-center text-xs text-gray-400 mt-2">{proJobsData.length} PRO jobs available — upgrade to see all</p>
          </div>
        )}
      </div>
    );
  }

  // PRO user view — full access with real data
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-[#111] flex items-center gap-2">
          PRO Jobs <span className="text-xs font-semibold bg-pink-50 text-[#ec008c] px-1.5 py-0.5 rounded">⭐️</span>
        </h1>
        <span className="text-xs font-semibold text-[#ec008c] bg-amber-50 border border-pink-200 px-2.5 py-1 rounded-full flex items-center gap-1">
          <Star size={11} className="fill-[#ec008c]" /> PRO Access
        </span>
      </div>
      {proJobsLoading ? (
        <div className="p-8 text-center bg-white rounded-2xl border border-gray-100">
          <div className="w-6 h-6 border-2 border-gray-200 border-t-[#ec008c] rounded-full animate-spin mx-auto" />
        </div>
      ) : !proJobsData?.length ? (
        <div className="p-8 text-center bg-white rounded-2xl border border-gray-100">
          <Star size={24} className="text-pink-300 mx-auto mb-2" />
          <p className="text-sm text-gray-500">No PRO jobs right now — check back soon.</p>
        </div>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 divide-y divide-gray-50">
          {(proJobsData as any[]).map((job: any) => {
            const isApplied = appliedProJobIds.has(job.id);
            return (
              <div key={job.id} className="flex items-center justify-between p-4">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-[#111]">{job.serviceType || "Open Position"}</p>
                  <p className="text-xs text-gray-500">{job.company}</p>
                  <p className="text-xs text-gray-400 flex items-center gap-1 mt-0.5">
                    <MapPin size={10} /> {job.workFromAnywhere ? "Work From Anywhere" : (formatLocation(job.location) ?? "Location TBD")}
                  </p>
                </div>
                <a
                  href={toProJobUrl({ id: job.id, company: job.company, serviceType: job.serviceType })}
                  className={`flex-shrink-0 text-xs font-semibold px-3 py-1.5 rounded-full flex items-center gap-1 transition-all ${
                    isApplied
                      ? "text-green-700 bg-green-50 border border-green-200 hover:bg-green-100"
                      : "text-gray-700 border border-gray-200 hover:bg-gray-50"
                  }`}
                >
                  {isApplied ? "View Application →" : <>Apply <ArrowRight size={11} /></>}
                </a>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Main Artist Dashboard ────────────────────────────────────────────────────
// Renders inside DashboardLayout — no sidebar of its own.
// Content is driven by the current URL path (/app, /app/jobs, etc.)

export default function ArtistDashboard() {
  const { user } = useAuth();
  const [location] = useLocation();

  function renderContent() {
    if (location.startsWith("/app/jobs")) return <JobsTab user={user} />;
    if (location.startsWith("/app/confirmations")) { window.location.replace("/app/bookings"); return null; }
    if (location.startsWith("/app/bookings")) return <BookingsTab />;
    if (location.startsWith("/app/payments")) return <PaymentsTab />;
    if (location.startsWith("/app/messages")) return null; // handled separately below
    if (location.startsWith("/app/profile")) return <ArtistProfilePage />;
    if (location.startsWith("/app/pro-jobs")) return <ProJobsTab />;
    if (location.startsWith("/app/benefits")) return <Benefits />;
    if (location.startsWith("/app/community")) { window.location.replace("/app"); return null; }
    if (location.startsWith("/app/settings")) return <ArtistSettings />;
    // Default: /app overview
    return <DashboardTab user={user} />;
  }

  if (location.startsWith("/app/messages")) {
    return <MessagesPage />;
  }

  return (
    <div className="max-w-5xl mx-auto px-4 py-4 md:px-6 md:py-8">
      {renderContent()}
    </div>
  );
}
