/*
 * ARTSWRK DASHBOARD — CERTIFIED TEACHERS & MASTER FACULTY
 *
 *   /app/certified-teachers       → Browse Artists › Certified teachers
 *   /app/master-faculty           → Browse Artists › Master faculty (BDC Faculty…)
 *   /app/certified-teachers/:id   → profile of someone not on Artswrk yet
 *
 * Final design (Claude Design canvas, "Browse sub-pages" + "FINAL"): dark ink
 * callout band, one search pill, logo chips that filter, Grid / Roster toggle,
 * simple cards. Studios never see "not on Artswrk yet": a teacher who has
 * joined opens their normal Artswrk profile, everyone else opens this one.
 *
 * Free to browse. Message → Premium or $40 for one artist. Invite to a Job is
 * free. No contact details ever reach the browser.
 */
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { ArrowLeft, ChevronLeft, ChevronRight, Eye, EyeOff, LayoutGrid, List, Loader2, MapPin, Search } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { CERT_PROGRAMS, certBadge, certProgramLabel, licenseStatusLabel, type CertGroup } from "@shared/certified";
import { CertBadges, InviteToJobButton, MessageButton, MessageComposer } from "@/components/certified/CertifiedUI";

const PAGE = 48;
const NAV_KEY = "artswrk.certified.nav";

const GRADIENTS = [
  "from-[#FF7171] to-[#EC008C]", "from-[#FFBC5D] to-[#F25722]", "from-[#a78bfa] to-[#EC008C]",
  "from-[#FF7171] to-[#F25722]", "from-[#f472b6] to-[#a855f7]",
];
function gradient(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) & 0xffffffff;
  return GRADIENTS[Math.abs(h) % GRADIENTS.length];
}
function initials(name: string) {
  const p = name.replace(/\./g, "").trim().split(/\s+/);
  return ((p[0]?.[0] ?? "?") + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase();
}
function place(t: { city?: string | null; state?: string | null; country?: string | null }) {
  const parts = [t.city, t.state && t.state !== "N/A" ? t.state : null, t.country && t.country !== "United States" ? t.country : null];
  return Array.from(new Set(parts.filter(Boolean))).join(", ");
}
function fmtDate(d?: string | null) {
  if (!d) return "";
  const [y, m, day] = d.slice(0, 10).split("-").map(Number);
  if (!y) return "";
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}
const round = (n: number) => (n >= 1000 ? `${(Math.floor(n / 100) * 100).toLocaleString()}+` : n.toLocaleString());

function StatusPill({ status, current }: { status?: string | null; current?: boolean }) {
  const label = licenseStatusLabel(status);
  const cls = current ? "bg-green-50 text-green-700" : label === "Pending" ? "bg-amber-50 text-amber-700" : "bg-gray-100 text-gray-500";
  return <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap ${cls}`}>{label}</span>;
}

function Photo({ src, name, seed, className }: { src?: string | null; name: string; seed: string; className: string }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken) {
    return <img src={src} alt={name} onError={() => setBroken(true)} className={`${className} object-cover object-top`} />;
  }
  return (
    <div className={`${className} bg-gradient-to-br ${gradient(seed)} flex items-center justify-center text-white font-semibold`}>
      <span className="text-4xl">{initials(name)}</span>
    </div>
  );
}

const GROUP_COPY: Record<CertGroup, { title: string; line: string; chipLabel: (key: string) => string }> = {
  certification: {
    title: "Find certified teachers",
    line: "Acrobatic Arts, Tap Roots and Aerial Arts certified. Current licenses first.",
    chipLabel: (k) => certProgramLabel(k),
  },
  faculty: {
    title: "Master faculty",
    line: "Verified faculty from the studios dancers train at.",
    chipLabel: (k) => certProgramLabel(k),
  },
};

const CHIP_LOGO: Record<string, string> = {
  "acrobatic-arts": "/certified/logo-aa.png",
  "tap-roots": "/certified/tap-roots.png",
  "bdc-faculty": "/certified/bdc-faculty.png",
};

// ─── Directory ────────────────────────────────────────────────────────────────

export function CertifiedDirectory({ group }: { group: CertGroup }) {
  const [, navigate] = useLocation();
  const [nameQ, setNameQ] = useState("");
  const [placeQ, setPlaceQ] = useState("");
  const [applied, setApplied] = useState({ search: "", place: "" });
  const [program, setProgram] = useState<string>("");
  const [license, setLicense] = useState<"all" | "current" | "lapsed">("all");
  const [view, setView] = useState<"grid" | "roster">("grid");
  const [page, setPage] = useState(0);
  const copy = GROUP_COPY[group];
  const programs = CERT_PROGRAMS.filter((p) => p.group === group);
  // Chips for programs that don't have their own badge art yet read "Soon".
  const upcoming = group === "faculty" ? ["Steps Faculty", "WRK Experience"] : [];

  useEffect(() => {
    const t = setTimeout(() => setApplied((a) => (a.search === nameQ.trim() ? a : { ...a, search: nameQ.trim() })), 350);
    return () => clearTimeout(t);
  }, [nameQ]);
  useEffect(() => setPage(0), [applied, program, license]);

  const { data: places } = trpc.certified.places.useQuery(undefined, { enabled: group === "certification" });
  const { data, isLoading, error } = trpc.certified.list.useQuery({
    group,
    search: applied.search || undefined,
    place: applied.place || undefined,
    program: (program || undefined) as any,
    license,
    limit: PAGE,
    offset: page * PAGE,
  }, { placeholderData: (prev) => prev });

  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const teachers = data?.teachers ?? [];

  function open(t: (typeof teachers)[number]) {
    try { sessionStorage.setItem(NAV_KEY, JSON.stringify({ ids: teachers.map((x) => x.id), back: window.location.pathname })); } catch {}
    if (t.artistUserId) navigate(`/app/artists/${t.artistUserId}`);
    else navigate(`/app/certified-teachers/${t.id}`);
  }

  return (
    <div className="max-w-6xl">
      {/* Callout band */}
      <section className="rounded-3xl bg-[#0e0e17] px-6 py-7 sm:px-8 text-white">
        <h1 className="text-[28px] leading-tight font-semibold">{copy.title}</h1>
        <p className="mt-1.5 text-sm text-white/70">{copy.line}</p>
        <form
          onSubmit={(e) => { e.preventDefault(); setApplied({ search: nameQ.trim(), place: placeQ.trim() }); }}
          className="mt-5 flex items-center bg-white rounded-full p-1.5 max-w-2xl"
        >
          <Search size={16} className="ml-3 text-gray-400 flex-shrink-0" />
          <input value={nameQ} onChange={(e) => setNameQ(e.target.value)} placeholder="Name or style" aria-label="Name or style"
            className="flex-1 min-w-0 px-3 py-2 text-sm text-[#111] bg-transparent focus:outline-none" />
          <span className="h-6 w-px bg-gray-200" />
          <MapPin size={15} className="ml-3 text-gray-400 flex-shrink-0" />
          <input value={placeQ} onChange={(e) => setPlaceQ(e.target.value)} placeholder="City or state" aria-label="City or state"
            className="w-32 sm:w-44 px-3 py-2 text-sm text-[#111] bg-transparent focus:outline-none" />
          <button type="submit" className="h-10 px-5 rounded-full bg-[#111] text-white text-sm font-semibold">Search</button>
        </form>
        <div className="mt-5 flex flex-wrap gap-2" role="group" aria-label="Filter">
          {[{ key: "", label: "All" }, ...programs.map((p) => ({ key: p.key, label: copy.chipLabel(p.key) }))].map((p) => {
            const active = program === p.key;
            const n = p.key ? data?.programCounts?.[p.key] : data?.programCounts?.all;
            const logo = CHIP_LOGO[p.key];
            return (
              <button key={p.key || "all"} type="button" aria-pressed={active} onClick={() => setProgram(p.key)}
                className={`flex items-center gap-2 h-11 pl-2 pr-4 rounded-full bg-white text-[#111] text-sm font-medium transition-shadow ${
                  active ? "ring-4 ring-white/45" : "opacity-90 hover:opacity-100"} ${logo ? "" : "pl-4"}`}>
                {logo && <img src={logo} alt="" className="h-7 w-7 rounded-full object-contain" />}
                {p.label}
                {n !== undefined && <span className="text-gray-400 tabular-nums">{Number(n).toLocaleString()}</span>}
              </button>
            );
          })}
          {upcoming.map((u) => (
            <span key={u} className="flex items-center gap-2 h-11 px-4 rounded-full bg-white/10 text-white/70 text-sm font-medium">
              {u} <span className="text-[11px] uppercase tracking-wide text-white/50">Soon</span>
            </span>
          ))}
        </div>
        {group === "certification" && places?.summary && (
          <p className="mt-4 text-xs text-white/60">
            {round(places.summary.total)} teachers · {round(places.summary.current)} current · {places.countries.length} countries
          </p>
        )}
      </section>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3 mt-6 mb-4">
        <p className="text-sm text-gray-500 flex-1"><span className="font-semibold text-[#111]">{total.toLocaleString()}</span> {group === "faculty" ? "faculty" : "teachers"}</p>
        {group === "certification" && (
          <select aria-label="License" value={license} onChange={(e) => setLicense(e.target.value as any)}
            className="h-10 px-3 rounded-full border border-gray-200 text-sm bg-white">
            <option value="all">All licenses</option>
            <option value="current">Current only</option>
            <option value="lapsed">Expired</option>
          </select>
        )}
        <div className="flex rounded-full border border-gray-200 bg-white p-1" role="group" aria-label="View">
          {([["grid", LayoutGrid, "Grid"], ["roster", List, "Roster"]] as const).map(([v, Icon, label]) => (
            <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}
              className={`h-8 px-3 rounded-full text-sm font-medium flex items-center gap-1.5 ${view === v ? "bg-[#111] text-white" : "text-gray-600"}`}>
              <Icon size={14} />{label}
            </button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-20 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>
      ) : error ? (
        <p className="py-16 text-center text-sm text-gray-500">{error.message}</p>
      ) : !teachers.length ? (
        <p className="py-16 text-center text-sm text-gray-500">No one matches. Try a nearby city.</p>
      ) : view === "grid" ? (
        <div className="grid grid-cols-1 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
          {teachers.map((t) => (
            <button key={t.id} type="button" onClick={() => open(t)}
              className="text-left bg-white rounded-2xl border border-gray-100 overflow-hidden hover:shadow-lg transition-shadow group">
              <div className="relative aspect-[4/5]">
                <Photo src={t.photo} name={t.name} seed={t.seed} className="w-full h-full" />
                <div className="absolute top-2.5 left-2.5"><CertBadges items={t.licenses} size={34} max={3} /></div>
                {t.isPro && <span className="absolute bottom-2.5 right-2.5 bg-[#ec008c] text-white text-[10px] font-semibold px-2 py-1 rounded-md">PRO</span>}
              </div>
              <div className="p-3">
                <p className="text-[15px] font-semibold text-[#111] truncate">{t.name}</p>
                <p className="text-xs text-gray-500 truncate mt-0.5">{place(t) || "\u00a0"}</p>
                <p className="text-xs text-gray-700 truncate mt-1.5">{certProgramLabel(t.licenses[0]?.program ?? "")}{!t.isCurrent ? " · Expired" : ""}</p>
              </div>
            </button>
          ))}
        </div>
      ) : (
        <div className="rounded-2xl border border-gray-200 bg-white overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="text-left text-xs font-medium text-gray-500 border-b border-gray-100">
              <tr><th className="px-4 py-3 font-medium">Name</th><th className="px-4 py-3 font-medium">Location</th><th className="px-4 py-3 font-medium">{group === "faculty" ? "Faculty" : "Certifications"}</th><th className="px-4 py-3 font-medium">License</th><th className="px-4 py-3" /></tr>
            </thead>
            <tbody>
              {teachers.map((t) => (
                <tr key={t.id} onClick={() => open(t)} className="border-t border-gray-100 cursor-pointer hover:bg-gray-50">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <Photo src={t.photo} name={t.name} seed={t.seed} className="w-10 h-10 rounded-full text-xs [&_span]:text-xs" />
                      <span className="font-semibold text-[#111]">{t.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-600">{place(t) || "—"}</td>
                  <td className="px-4 py-3"><CertBadges items={t.licenses} size={28} max={5} /></td>
                  <td className="px-4 py-3"><StatusPill status={t.licenses[0]?.status} current={t.isCurrent} /></td>
                  <td className="px-4 py-3 text-right">
                    <span className="inline-flex h-9 items-center px-4 rounded-full border border-gray-300 text-sm font-semibold text-[#111]">View profile</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 mt-6 text-sm text-gray-500">
          <button type="button" disabled={page === 0} onClick={() => { setPage(page - 1); window.scrollTo(0, 0); }}
            className="h-10 px-5 rounded-full border border-gray-200 bg-white font-semibold disabled:opacity-40">Previous</button>
          <span>Page {page + 1} of {pages}</span>
          <button type="button" disabled={page >= pages - 1} onClick={() => { setPage(page + 1); window.scrollTo(0, 0); }}
            className="h-10 px-5 rounded-full border border-gray-200 bg-white font-semibold disabled:opacity-40">Next</button>
        </div>
      )}
    </div>
  );
}

export default function CertifiedTeachers() {
  return <CertifiedDirectory group="certification" />;
}

export function MasterFaculty() {
  return <CertifiedDirectory group="faculty" />;
}

// ─── Profile (not on Artswrk yet) ─────────────────────────────────────────────

function usePrevNext(id: number) {
  return useMemo(() => {
    try {
      const nav = JSON.parse(sessionStorage.getItem(NAV_KEY) || "null") as { ids: number[]; back: string } | null;
      if (!nav) return { prev: null, next: null, back: "/app/certified-teachers" };
      const i = nav.ids.indexOf(id);
      return { prev: i > 0 ? nav.ids[i - 1] : null, next: i >= 0 && i < nav.ids.length - 1 ? nav.ids[i + 1] : null, back: nav.back };
    } catch {
      return { prev: null, next: null, back: "/app/certified-teachers" };
    }
  }, [id]);
}

export function CertifiedTeacherProfile() {
  const params = useParams<{ id: string }>();
  const id = Number(params.id);
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const isAdmin = (user as any)?.role === "admin";
  const utils = trpc.useUtils();
  const { prev, next, back } = usePrevNext(id);
  const [composeOpen, setComposeOpen] = useState(false);
  const { data: t, isLoading, error } = trpc.certified.get.useQuery({ id }, { enabled: Number.isFinite(id) });
  const setHidden = trpc.certified.setHidden.useMutation({
    onSuccess: (_r, v) => {
      toast.success(v.hidden ? "Hidden from studios" : "Visible to studios");
      utils.certified.get.invalidate({ id });
      utils.certified.list.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  // Joined since the studio opened the list: show their real profile.
  useEffect(() => { if (t?.artistUserId) navigate(`/app/artists/${t.artistUserId}`, { replace: true }); }, [t?.artistUserId, navigate]);

  const go = (to: number | null) => {
    if (!to) return;
    // The neighbour may have joined Artswrk; /app/certified-teachers/:id redirects then.
    navigate(`/app/certified-teachers/${to}`);
  };

  const nav = (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
      <Link href={back} className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#111]"><ArrowLeft size={15} />Back to artists</Link>
      <div className="flex items-center gap-2">
        <button type="button" disabled={!prev} onClick={() => go(prev)} aria-label="Previous artist"
          className="h-9 px-3 rounded-full border border-gray-200 bg-white text-sm font-medium flex items-center gap-1 disabled:opacity-40"><ChevronLeft size={15} />Previous</button>
        <button type="button" disabled={!next} onClick={() => go(next)} aria-label="Next artist"
          className="h-9 px-3 rounded-full border border-gray-200 bg-white text-sm font-medium flex items-center gap-1 disabled:opacity-40">Next<ChevronRight size={15} /></button>
      </div>
    </div>
  );

  if (isLoading) return <div className="flex justify-center py-20 text-gray-400"><Loader2 className="animate-spin" /></div>;
  if (error || !t) return <div className="max-w-5xl">{nav}<p className="py-16 text-center text-sm text-gray-500">This profile isn’t available.</p></div>;

  const current = t.licenses.filter((l) => l.current);
  const headline = current[0] ?? t.licenses[0];

  return (
    <div className="max-w-5xl">
      {nav}
      <div className="flex flex-col md:flex-row gap-8 items-start">
        <div className="flex-1 min-w-0">
          <div className="flex flex-col sm:flex-row gap-6 items-start">
            <div className="relative flex-shrink-0">
              <Photo src={t.photo} name={t.name} seed={t.seed} className="w-[200px] h-[240px] rounded-3xl" />
              <div className="absolute -bottom-3 -right-3"><CertBadges items={t.licenses} size={52} max={1} /></div>
            </div>
            <div className="min-w-0 pt-1">
              <h1 className="text-[28px] leading-tight font-semibold text-[#111]">{t.name}</h1>
              <p className="text-sm text-gray-500 mt-1">{place(t) || "Location not listed"}</p>
              {headline && <p className="text-sm text-[#111] mt-3 font-medium">{certProgramLabel(headline.program)}{headline.course && headline.program !== "bdc-faculty" ? ` · ${headline.course}` : ""}</p>}
              {t.styles && <p className="text-sm text-gray-600 mt-1">{t.styles}</p>}
              {t.hidden && <p className="mt-3 px-3 py-1.5 rounded-full bg-amber-50 text-amber-800 text-xs font-medium inline-block">Hidden from studios</p>}
            </div>
          </div>

          {t.bio && (
            <section className="mt-8">
              <h2 className="text-lg font-semibold text-[#111] mb-2">About</h2>
              <div className="text-[15px] leading-relaxed text-gray-700 space-y-3">
                {t.bio.split(/\n{2,}/).map((p, i) => <p key={i}>{p}</p>)}
              </div>
            </section>
          )}

          <section className="mt-8">
            <h2 className="text-lg font-semibold text-[#111] mb-3">{t.programs.includes("bdc-faculty") && t.programs.length === 1 ? "Faculty" : "Certified"}</h2>
            <div className="rounded-2xl border border-gray-200 bg-white divide-y divide-gray-100">
              {t.licenses.map((l) => {
                const b = certBadge(l.program, l.course);
                const dates = [l.startDate ? `Since ${fmtDate(l.startDate)}` : "", l.endDate && !l.current ? `Ended ${fmtDate(l.endDate)}` : ""].filter(Boolean).join(" · ");
                return (
                  <div key={l.id} className="flex items-center gap-4 p-4">
                    {"img" in b
                      ? <img src={b.img} alt={b.alt} className={`w-12 h-12 rounded-full ${l.current ? "" : "opacity-40 grayscale"}`} />
                      : <span className="w-12 h-12 rounded-full border border-gray-200 text-[10px] font-semibold flex items-center justify-center text-center p-1">{b.chip}</span>}
                    <div className="flex-1 min-w-0">
                      <p className="font-semibold text-[#111] text-sm">{certProgramLabel(l.program)}</p>
                      <p className="text-xs text-gray-500">{[l.program === "bdc-faculty" ? "Verified by Broadway Dance Center" : l.course, dates].filter(Boolean).join(" · ")}</p>
                    </div>
                    <StatusPill status={l.status} current={l.current} />
                  </div>
                );
              })}
            </div>
          </section>

          {t.courses.length > 0 && (
            <section className="mt-8">
              <h2 className="text-lg font-semibold text-[#111] mb-3">Training</h2>
              <div className="rounded-2xl border border-gray-200 bg-white divide-y divide-gray-100">
                {t.courses.map((c) => (
                  <div key={c.id} className="flex flex-wrap gap-x-4 p-4 text-sm">
                    <span className="flex-1 min-w-[200px] text-[#111]">{c.course}</span>
                    <span className="text-gray-500">{fmtDate(c.startDate)}{c.venue ? ` · ${c.venue}` : ""}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>

        {/* Side card */}
        <aside className="w-full md:w-72 flex-shrink-0 md:sticky md:top-6 space-y-3">
          <div className="rounded-3xl border border-gray-200 bg-white p-5 space-y-3">
            <InviteToJobButton target={{ certifiedTeacherId: t.id }} name={t.name} />
            <MessageButton target={{ certifiedTeacherId: t.id }} name={t.name} onMessage={() => setComposeOpen(true)} />
            <p className="text-xs text-gray-500 text-center pt-1">Inviting is free. Messaging is Premium or $40 for {t.name.split(" ")[0]}.</p>
          </div>
          {isAdmin && (
            <div className="rounded-3xl border border-dashed border-gray-300 p-4 text-xs text-gray-600 space-y-2">
              <p className="font-semibold text-[#111]">Team only</p>
              {(t as any).admin?.privateNotes?.rate && <p>Rate: {(t as any).admin.privateNotes.rate}</p>}
              {(t as any).admin?.privateNotes?.travel && <p>Travel: {(t as any).admin.privateNotes.travel}</p>}
              <button type="button" disabled={setHidden.isPending}
                onClick={() => setHidden.mutate({ id: t.id, hidden: !t.hidden, reason: t.hidden ? undefined : "Hidden by admin" })}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-full border border-gray-200 bg-white font-semibold text-gray-700">
                {t.hidden ? <><Eye size={13} />Show to studios</> : <><EyeOff size={13} />Hide from studios</>}
              </button>
            </div>
          )}
        </aside>
      </div>
      <MessageComposer open={composeOpen} onOpenChange={setComposeOpen} certifiedTeacherId={t.id} name={t.name} claimed={false} />
    </div>
  );
}
