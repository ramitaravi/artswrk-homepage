/*
 * ARTSWRK DASHBOARD — CERTIFIED TEACHERS
 * Every teacher certified through Acrobatic Arts, Aerial Arts and Tap Roots,
 * whether or not they've joined Artswrk yet. Built from the prototype at
 * claude.ai/artifact/6tcoPgV62bj8mbi3QQpuWK.
 *
 *   /app/certified-teachers       → directory (current licenses listed first)
 *   /app/certified-teachers/:id   → profile
 *
 * Teachers who haven't joined show as unclaimed: first name + last initial,
 * town, certifications and course history. No contact details are sent to
 * the browser. Once they join with the same email, the profile links to
 * their Artswrk profile.
 */
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "wouter";
import { ArrowLeft, Loader2, Search, BadgeCheck, EyeOff, Eye } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import { CERT_PROGRAMS, certBadge, certProgramLabel, licenseStatusLabel } from "@shared/certified";

const PAGE = 50;

const AVATAR_COLORS = [
  "bg-purple-500", "bg-blue-500", "bg-pink-500", "bg-green-500", "bg-orange-500",
  "bg-teal-500", "bg-indigo-500", "bg-violet-500", "bg-rose-500", "bg-cyan-500",
];
function avatarColor(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) & 0xffffffff;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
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
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

const REGION_LABEL: Record<string, string> = {
  "United States": "State", Canada: "Province", Australia: "State or territory",
  "United Kingdom": "Nation", Ireland: "County", "New Zealand": "Region", "South Africa": "Province",
};

type Lic = { program: string; course?: string | null; status?: string | null; current?: boolean };

function StatusPill({ status, current }: { status?: string | null; current?: boolean }) {
  const label = licenseStatusLabel(status);
  const cls = current
    ? "bg-green-50 text-green-700"
    : label === "Pending" ? "bg-amber-50 text-amber-700" : "bg-red-50 text-red-700";
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${cls}`}>
      <span className="w-1.5 h-1.5 rounded-full bg-current" />{label}
    </span>
  );
}

function Badges({ licenses, size = 36, max = 6 }: { licenses: Lic[]; size?: number; max?: number }) {
  const seen = new Set<string>();
  const out: React.ReactNode[] = [];
  for (const l of licenses) {
    const b = certBadge(l.program, l.course);
    const key = "img" in b ? b.img : b.chip;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push("img" in b
      ? <img key={key} src={b.img} alt={b.alt} title={b.alt} style={{ height: size, width: size }}
          className={`rounded-full ${l.current ? "" : "opacity-40 grayscale"}`} />
      : <span key={key} title={b.chip} style={{ height: size, width: size }}
          className={`rounded-full border border-gray-200 bg-gray-50 text-[8px] font-bold leading-tight flex items-center justify-center text-center p-1 text-gray-700 ${l.current ? "" : "opacity-40"}`}>
          {b.chip}
        </span>);
  }
  return <div className="flex flex-wrap items-center gap-1">{out.slice(0, max)}</div>;
}

// ─── Directory ────────────────────────────────────────────────────────────────

export default function CertifiedTeachers() {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [program, setProgram] = useState<string>("");
  const [license, setLicense] = useState<"all" | "current" | "lapsed">("all");
  const [country, setCountry] = useState("");
  const [state, setState] = useState("");
  const [page, setPage] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => { setDebounced(search.trim()); setPage(0); }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const { data: places } = trpc.certified.places.useQuery();
  const { data, isLoading, error } = trpc.certified.list.useQuery({
    search: debounced || undefined,
    program: (program || undefined) as any,
    license,
    country: country || undefined,
    state: state || undefined,
    limit: PAGE,
    offset: page * PAGE,
  }, { placeholderData: (prev) => prev });

  const states = useMemo(
    () => (places?.states ?? []).filter((s) => s.country === country),
    [places, country],
  );
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const reset = () => setPage(0);

  return (
    <div className="max-w-6xl">
      <div className="mb-5">
        <h1 className="text-2xl font-black text-[#111]">Certified Teachers</h1>
        <p className="text-sm text-gray-500 mt-1 max-w-2xl">
          Teachers certified through Acrobatic Arts, Aerial Arts and Tap Roots. Filter by certification and place,
          then open a teacher to see their licenses and training.
        </p>
      </div>

      {places?.summary && (
        <div className="flex flex-wrap gap-3 mb-5">
          {[
            [places.summary.total, "Certified teachers"],
            [places.summary.current, "Current license"],
            [places.summary.onArtswrk, "On Artswrk"],
            [places.countries.length, "Countries"],
          ].map(([n, label]) => (
            <div key={label as string} className="px-4 py-3 rounded-2xl border border-gray-200 bg-white min-w-[130px]">
              <p className="text-xl font-black text-[#111] tabular-nums">{Number(n).toLocaleString()}</p>
              <p className="text-xs text-gray-500">{label}</p>
            </div>
          ))}
        </div>
      )}

      {/* Certification chips */}
      <div className="flex flex-wrap items-center gap-2 mb-3" role="group" aria-label="Filter by certification">
        {[{ key: "", label: "All certifications" }, ...CERT_PROGRAMS].map((p) => {
          const active = program === p.key;
          const n = p.key ? data?.programCounts?.[p.key] : data?.programCounts?.all;
          const logo = p.key === "acrobatic-arts" ? "/certified/logo-aa.png" : p.key === "tap-roots" ? "/certified/tap-roots.png" : null;
          return (
            <button
              key={p.key || "all"}
              type="button"
              aria-pressed={active}
              onClick={() => { setProgram(p.key); reset(); }}
              className={`flex items-center gap-2 h-11 px-3.5 rounded-xl border-2 text-xs font-bold transition-all bg-white ${
                active ? "border-[#F25722] ring-2 ring-[#F25722]/20 text-[#111]" : "border-gray-200 text-gray-700 hover:border-gray-400"
              }`}
            >
              {logo && <img src={logo} alt="" className="h-6 w-auto max-w-[90px] object-contain" />}
              {!logo || p.key !== "acrobatic-arts" ? p.label : <span className="sr-only">{p.label}</span>}
              {n !== undefined && <span className="text-gray-400 tabular-nums">{Number(n).toLocaleString()}</span>}
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row flex-wrap gap-2 mb-4">
        <div className="relative flex-1 min-w-[220px]">
          <Search size={15} className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name or town"
            aria-label="Search by name or town"
            className="w-full pl-11 pr-4 py-3 rounded-2xl border border-gray-200 text-sm bg-white focus:outline-none focus:border-[#FFBC5D]"
          />
        </div>
        <select aria-label="License" value={license} onChange={(e) => { setLicense(e.target.value as any); reset(); }}
          className="px-3 py-3 rounded-2xl border border-gray-200 text-sm bg-white">
          <option value="all">All licenses (current first)</option>
          <option value="current">Current license only</option>
          <option value="lapsed">Expired or cancelled</option>
        </select>
        <select aria-label="Country" value={country} onChange={(e) => { setCountry(e.target.value); setState(""); reset(); }}
          className="px-3 py-3 rounded-2xl border border-gray-200 text-sm bg-white">
          <option value="">All countries</option>
          {(places?.countries ?? []).map((c) => <option key={c.country} value={c.country}>{c.country} ({c.n.toLocaleString()})</option>)}
        </select>
        <select aria-label={REGION_LABEL[country] ?? "Region"} value={state} disabled={!country || states.length === 0}
          onChange={(e) => { setState(e.target.value); reset(); }}
          className="px-3 py-3 rounded-2xl border border-gray-200 text-sm bg-white disabled:opacity-50">
          <option value="">{country ? `All ${(REGION_LABEL[country] ?? "regions").toLowerCase()}s` : "Pick a country first"}</option>
          {states.map((s) => <option key={s.state} value={s.state}>{s.state} ({s.n.toLocaleString()})</option>)}
        </select>
      </div>

      <p className="text-sm text-gray-500 mb-2"><span className="font-bold text-[#111]">{total.toLocaleString()}</span> teachers match</p>

      <div className="rounded-2xl border border-gray-200 bg-white overflow-x-auto">
        {isLoading ? (
          <div className="flex items-center justify-center py-16 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>
        ) : error ? (
          <p className="py-16 text-center text-sm text-gray-500">{error.message}</p>
        ) : !data?.teachers.length ? (
          <p className="py-16 text-center text-sm text-gray-500">No teachers match these filters.</p>
        ) : (
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-gray-50 text-left text-[11px] font-bold uppercase tracking-wide text-gray-500">
              <tr><th className="px-4 py-3">Teacher</th><th className="px-4 py-3">Location</th><th className="px-4 py-3">Certifications</th><th className="px-4 py-3">License</th></tr>
            </thead>
            <tbody>
              {data.teachers.map((t) => (
                <tr key={t.id} onClick={() => navigate(`/app/certified-teachers/${t.id}`)}
                  className="border-t border-gray-100 cursor-pointer hover:bg-gray-50">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <span className={`w-9 h-9 rounded-full flex items-center justify-center text-xs font-black text-white ${avatarColor(t.seed)}`} aria-hidden>{initials(t.name)}</span>
                      <div className="min-w-0">
                        <Link href={`/app/certified-teachers/${t.id}`} onClick={(e) => e.stopPropagation()} className="font-semibold text-[#111] hover:underline">{t.name}</Link>
                        {t.artistUserId && <p className="text-[11px] font-semibold text-[#F25722] flex items-center gap-1"><BadgeCheck size={12} />On Artswrk</p>}
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-600">{place(t) || "Not listed"}</td>
                  <td className="px-4 py-3"><Badges licenses={t.licenses} max={5} /></td>
                  <td className="px-4 py-3"><StatusPill status={t.licenses[0]?.status} current={t.isCurrent} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="flex items-center justify-center gap-3 mt-4 text-sm text-gray-500">
        <button type="button" disabled={page === 0} onClick={() => { setPage(page - 1); window.scrollTo(0, 0); }}
          className="px-4 py-2 rounded-xl border border-gray-200 bg-white font-semibold disabled:opacity-40">Previous</button>
        <span>Page {page + 1} of {pages}</span>
        <button type="button" disabled={page >= pages - 1} onClick={() => { setPage(page + 1); window.scrollTo(0, 0); }}
          className="px-4 py-2 rounded-xl border border-gray-200 bg-white font-semibold disabled:opacity-40">Next</button>
      </div>
    </div>
  );
}

// ─── Profile ──────────────────────────────────────────────────────────────────

export function CertifiedTeacherProfile() {
  const params = useParams<{ id: string }>();
  const id = Number(params.id);
  const { user } = useAuth();
  const isAdmin = (user as any)?.role === "admin";
  const utils = trpc.useUtils();
  const { data: t, isLoading, error } = trpc.certified.get.useQuery({ id }, { enabled: Number.isFinite(id) });
  const setHidden = trpc.certified.setHidden.useMutation({
    onSuccess: (_r, v) => {
      toast.success(v.hidden ? "Hidden from the directory" : "Back in the directory");
      utils.certified.get.invalidate({ id });
      utils.certified.list.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  if (isLoading) return <div className="flex justify-center py-20 text-gray-400"><Loader2 className="animate-spin" /></div>;
  if (error || !t) {
    return (
      <div>
        <Link href="/app/certified-teachers" className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#F25722]"><ArrowLeft size={14} />All certified teachers</Link>
        <p className="py-16 text-center text-sm text-gray-500">{error?.message ?? "This teacher isn't in the directory."}</p>
      </div>
    );
  }

  const topBadge = t.licenses.map((l) => certBadge(l.program, l.course)).find((b) => "img" in b) as { img: string; alt: string } | undefined;

  return (
    <div className="max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <Link href="/app/certified-teachers" className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#F25722]"><ArrowLeft size={14} />All certified teachers</Link>
        {isAdmin && (
          <button type="button" disabled={setHidden.isPending}
            onClick={() => setHidden.mutate({ id: t.id, hidden: !t.hidden, reason: t.hidden ? undefined : "Hidden by admin" })}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-gray-200 bg-white text-xs font-semibold text-gray-700">
            {t.hidden ? <><Eye size={13} />Show in directory</> : <><EyeOff size={13} />Hide from directory</>}
          </button>
        )}
      </div>

      <h1 className="text-2xl font-black text-[#111]">{t.name}</h1>
      <p className="text-sm text-gray-500 mt-1">{place(t) || "Location not listed"}{t.division ? ` · ${t.division} division` : ""}</p>
      {t.hidden && <p className="mt-3 px-3 py-2 rounded-xl bg-amber-50 text-amber-800 text-xs font-semibold inline-block">Hidden from studios</p>}

      <div className="flex flex-wrap gap-6 mt-5 items-start">
        <div className="w-full sm:w-[300px] rounded-2xl border border-gray-200 bg-white overflow-hidden flex-shrink-0">
          <div className={`h-36 relative flex items-center justify-center text-5xl font-black text-white ${avatarColor(t.seed)}`}>
            {initials(t.name)}
            {topBadge && <img src={topBadge.img} alt="" className="absolute right-3 -bottom-7 w-16 h-16 rounded-full border-4 border-white" />}
          </div>
          <div className="p-4 pt-9 space-y-2">
            <Badges licenses={t.licenses} size={34} max={9} />
            {t.artistUserId ? (
              <Link href={`/app/artists/${t.artistUserId}`}
                className="mt-2 flex items-center justify-center gap-1.5 w-full py-2.5 rounded-xl text-sm font-bold text-white bg-[#F25722] hover:opacity-90">
                <BadgeCheck size={15} />View Artswrk profile
              </Link>
            ) : (
              <>
                <p className="text-xs text-gray-500 pt-1">Not on Artswrk yet. Post a job and we'll share it with certified teachers near you.</p>
                <Link href="/post-job" className="flex items-center justify-center w-full py-2.5 rounded-xl text-sm font-bold text-white bg-[#111] hover:opacity-90">Post a job</Link>
              </>
            )}
          </div>
        </div>

        <div className="flex-1 min-w-0 space-y-4">
          <section className="rounded-2xl border border-gray-200 bg-white p-5">
            <h2 className="text-base font-bold text-[#111] mb-3">Certifications</h2>
            <div className="divide-y divide-gray-100">
              {t.licenses.map((l) => {
                const b = certBadge(l.program, l.course);
                const dates = [l.startDate ? `Started ${fmtDate(l.startDate)}` : "", l.endDate ? `${l.current ? "Renews" : "Ended"} ${fmtDate(l.endDate)}` : ""].filter(Boolean).join(" · ");
                return (
                  <div key={l.id} className="flex flex-wrap items-center gap-4 py-3 first:pt-0 last:pb-0">
                    <div className="w-14 h-14 flex items-center justify-center flex-shrink-0">
                      {"img" in b
                        ? <img src={b.img} alt={b.alt} className={`w-14 h-14 rounded-full ${l.current ? "" : "opacity-40 grayscale"}`} />
                        : <span className="w-14 h-14 rounded-full border-2 border-gray-200 bg-gray-50 text-[10px] font-bold text-center leading-tight flex items-center justify-center p-1">{b.chip}</span>}
                    </div>
                    <div className="flex-1 min-w-[200px]">
                      <p className="font-semibold text-[#111]">{certProgramLabel(l.program)}{l.course ? <span className="font-normal text-gray-500"> · {l.course}</span> : null}</p>
                      <p className="text-xs text-gray-500">{[l.licenseType, dates].filter(Boolean).join(" · ")}</p>
                    </div>
                    <StatusPill status={l.status} current={l.current} />
                  </div>
                );
              })}
            </div>
          </section>

          {t.courses.length > 0 && (
            <section className="rounded-2xl border border-gray-200 bg-white p-5">
              <h2 className="text-base font-bold text-[#111] mb-3">Training completed</h2>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[460px] text-sm">
                  <thead className="text-left text-[11px] font-bold uppercase tracking-wide text-gray-500">
                    <tr><th className="pb-2 pr-4">Course</th><th className="pb-2 pr-4">Date</th><th className="pb-2">Where</th></tr>
                  </thead>
                  <tbody>
                    {t.courses.map((c) => (
                      <tr key={c.id} className="border-t border-gray-100">
                        <td className="py-2 pr-4 text-[#111]">{c.course}</td>
                        <td className="py-2 pr-4 text-gray-600 whitespace-nowrap">{fmtDate(c.startDate)}</td>
                        <td className="py-2 text-gray-600">{c.venue}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
