/**
 * Certified teacher directory: queries and the `certified` tRPC router.
 *
 * Studios (and admins) browse every teacher certified through Acrobatic Arts,
 * Aerial Arts and Tap Roots, whether or not they have joined Artswrk yet.
 * Teachers who haven't joined show as an unclaimed profile: first name and
 * last initial, town, certifications and course history. Email, phone and age
 * are never stored in a column this router returns.
 *
 * Data comes from scripts/import-certified-teachers.mjs. When someone joins
 * Artswrk with the same email, linkCertifiedTeacherByEmail claims the profile
 * and tags the new account with the matching affiliation, so they also show up
 * under that affiliation on Browse Artists.
 */
import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { adminProcedure, protectedProcedure, publicProcedure, router } from "./_core/trpc";
import {
  addArtistAffiliation, findOrCreateAffiliation, getDb, getUserById, getJobById,
  getOrCreateConversation, sendMessageToConversation,
} from "./db";
import {
  certifiedCourses, certifiedLicenses, certifiedTeachers, jobs, studioOutreach, users,
} from "../drizzle/schema";
import { isArtistAccount } from "@shared/accountRole";
import {
  CERT_PROGRAMS,
  CERT_PROGRAM_KEYS,
  certIssuerName,
  certProgramLabel,
  certProgramsInGroup,
  certPublicName,
  isCurrentLicenseStatus,
  licenseStatusRank,
  normalizeCertEmail,
  type CertGroup,
} from "@shared/certified";
import { isJobPubliclyLive } from "@shared/jobStatus";
import { jobUrl } from "@shared/jobUrl";

const PASSED_COURSE_RESULTS = ["pass", "complete", "completed"];

type ListInput = {
  group?: CertGroup;
  search?: string;
  /** City, state or ZIP-area text from the "City" field. */
  place?: string;
  program?: string;
  license?: "all" | "current" | "lapsed";
  country?: string;
  state?: string;
  limit: number;
  offset: number;
};

/**
 * Curated faculty profiles (BDC) reach studios only once the team approves
 * them. Certification records (Acrobatic Arts, Tap Roots) need no review.
 */
function visibleToStudios(): SQL {
  return sql`(${certifiedTeachers.approvedAt} IS NOT NULL OR ${certifiedTeachers.programs} IS NULL OR FIND_IN_SET('bdc-faculty', ${certifiedTeachers.programs}) = 0)`;
}

function listConditions(input: ListInput, opts: { skipProgram?: boolean } = {}): SQL[] {
  const c: SQL[] = [eq(certifiedTeachers.hidden, false), visibleToStudios()];
  if (input.group) {
    const keys = certProgramsInGroup(input.group);
    c.push(or(...keys.map((k) => sql`FIND_IN_SET(${k}, ${certifiedTeachers.programs}) > 0`))!);
  }
  if (input.country) c.push(eq(certifiedTeachers.country, input.country));
  if (input.state) c.push(eq(certifiedTeachers.state, input.state));
  if (input.license === "current") c.push(eq(certifiedTeachers.isCurrent, true));
  if (input.license === "lapsed") c.push(eq(certifiedTeachers.isCurrent, false));
  if (!opts.skipProgram && input.program) {
    c.push(sql`FIND_IN_SET(${input.program}, ${certifiedTeachers.programs}) > 0`);
  }
  const pl = input.place?.trim();
  if (pl) {
    const like_ = `%${pl}%`;
    c.push(or(like(certifiedTeachers.city, like_), like(certifiedTeachers.state, like_), like(certifiedTeachers.country, like_))!);
  }
  const q = input.search?.trim();
  if (q) {
    const like_ = `%${q}%`;
    c.push(or(
      like(certifiedTeachers.firstName, like_),
      like(certifiedTeachers.lastName, like_),
      like(certifiedTeachers.city, like_),
      like(certifiedTeachers.styles, like_),
      sql`CONCAT_WS(' ', ${certifiedTeachers.firstName}, ${certifiedTeachers.lastName}) LIKE ${like_}`,
    )!);
  }
  return c;
}

export async function listCertifiedTeachers(input: ListInput) {
  const db = await getDb();
  if (!db) return { teachers: [], total: 0, programCounts: {} as Record<string, number> };

  const where = and(...listConditions(input));
  const [{ total }] = await db
    .select({ total: sql<number>`COUNT(*)` })
    .from(certifiedTeachers)
    .where(where);

  const rows = await db
    .select({
      id: certifiedTeachers.id,
      firstName: certifiedTeachers.firstName,
      lastName: certifiedTeachers.lastName,
      city: certifiedTeachers.city,
      state: certifiedTeachers.state,
      country: certifiedTeachers.country,
      isCurrent: certifiedTeachers.isCurrent,
      userId: certifiedTeachers.userId,
      photoUrl: certifiedTeachers.photoUrl,
      styles: certifiedTeachers.styles,
      userPhoto: users.profilePicture,
      userPro: users.artswrkPro,
    })
    .from(certifiedTeachers)
    .leftJoin(users, eq(users.id, certifiedTeachers.userId))
    .where(where)
    // Current licenses first, then best status, then name.
    .orderBy(
      desc(certifiedTeachers.isCurrent),
      asc(certifiedTeachers.statusRank),
      asc(certifiedTeachers.lastName),
      asc(certifiedTeachers.firstName),
    )
    .limit(input.limit)
    .offset(input.offset);

  const ids = rows.map((r) => r.id);
  const licenses = ids.length
    ? await db
        .select({
          teacherId: certifiedLicenses.teacherId,
          program: certifiedLicenses.program,
          course: certifiedLicenses.course,
          status: certifiedLicenses.status,
        })
        .from(certifiedLicenses)
        .where(inArray(certifiedLicenses.teacherId, ids))
    : [];

  // Program counts under every filter except the program one, for the chips.
  const countCols = Object.fromEntries(
    CERT_PROGRAM_KEYS.map((k) => [k, sql<number>`SUM(FIND_IN_SET(${k}, ${certifiedTeachers.programs}) > 0)`]),
  );
  const [counts] = await db
    .select({ all: sql<number>`COUNT(*)`, ...countCols })
    .from(certifiedTeachers)
    .where(and(...listConditions(input, { skipProgram: true })));
  const programCounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts ?? {})) programCounts[k] = Number(v ?? 0);

  return {
    total: Number(total),
    programCounts,
    teachers: rows.map((r) => ({
      id: r.id,
      name: certPublicName(r.firstName, r.lastName),
      seed: `${r.firstName ?? ""}${r.lastName ?? ""}${r.id}`,
      city: r.city,
      state: r.state,
      country: r.country,
      isCurrent: r.isCurrent,
      artistUserId: r.userId,
      photo: r.userPhoto || r.photoUrl || null,
      isPro: !!r.userPro,
      styles: r.styles,
      licenses: licenses
        .filter((l) => l.teacherId === r.id)
        .sort((a, b) => licenseStatusRank(a.status) - licenseStatusRank(b.status))
        .map(({ program, course, status }) => ({ program, course, status, current: isCurrentLicenseStatus(status) })),
    })),
  };
}

/** Countries and states that have at least one visible teacher. */
export async function getCertifiedPlaces() {
  const db = await getDb();
  if (!db) return { countries: [], states: [] };
  const countries = await db
    .select({ country: certifiedTeachers.country, n: sql<number>`COUNT(*)` })
    .from(certifiedTeachers)
    .where(and(eq(certifiedTeachers.hidden, false), sql`${certifiedTeachers.country} IS NOT NULL AND ${certifiedTeachers.country} <> ''`))
    .groupBy(certifiedTeachers.country)
    .orderBy(desc(sql`COUNT(*)`));
  const states = await db
    .select({ country: certifiedTeachers.country, state: certifiedTeachers.state, n: sql<number>`COUNT(*)` })
    .from(certifiedTeachers)
    .where(and(
      eq(certifiedTeachers.hidden, false),
      sql`${certifiedTeachers.state} IS NOT NULL AND ${certifiedTeachers.state} NOT IN ('', 'N/A')`,
    ))
    .groupBy(certifiedTeachers.country, certifiedTeachers.state)
    .orderBy(asc(certifiedTeachers.state));
  const [summary] = await db
    .select({
      total: sql<number>`COUNT(*)`,
      current: sql<number>`SUM(${certifiedTeachers.isCurrent})`,
      onArtswrk: sql<number>`SUM(${certifiedTeachers.userId} IS NOT NULL)`,
    })
    .from(certifiedTeachers)
    .where(and(eq(certifiedTeachers.hidden, false), visibleToStudios()));
  return {
    countries: countries.map((c) => ({ country: c.country!, n: Number(c.n) })),
    states: states.map((s) => ({ country: s.country!, state: s.state!, n: Number(s.n) })),
    summary: {
      total: Number(summary?.total ?? 0),
      current: Number(summary?.current ?? 0),
      onArtswrk: Number(summary?.onArtswrk ?? 0),
    },
  };
}

export async function getCertifiedTeacher(id: number, opts: { includeHidden?: boolean; isAdmin?: boolean } = {}) {
  const db = await getDb();
  if (!db) return null;
  const [t] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.id, id)).limit(1);
  if (!t || (t.hidden && !opts.includeHidden)) return null;
  const programs = (t.programs ?? "").split(",").filter(Boolean);
  if (!opts.isAdmin && programs.includes("bdc-faculty") && !t.approvedAt) return null;

  const licenses = await db
    .select()
    .from(certifiedLicenses)
    .where(eq(certifiedLicenses.teacherId, id));
  const courses = await db
    .select()
    .from(certifiedCourses)
    .where(and(
      eq(certifiedCourses.teacherId, id),
      inArray(sql`LOWER(${certifiedCourses.result})`, PASSED_COURSE_RESULTS),
    ))
    .orderBy(desc(certifiedCourses.startDate));

  return {
    id: t.id,
    name: certPublicName(t.firstName, t.lastName),
    seed: `${t.firstName ?? ""}${t.lastName ?? ""}${t.id}`,
    city: t.city,
    state: t.state,
    country: t.country,
    division: t.division,
    isCurrent: t.isCurrent,
    artistUserId: t.userId,
    hidden: t.hidden,
    programs,
    bio: t.bio,
    photo: t.photoUrl,
    credits: t.credits,
    styles: t.styles,
    approvedAt: t.approvedAt,
    // Team-only fields (email, rate, availability), admins only.
    ...(opts.isAdmin ? {
      admin: {
        email: t.email, privateNotes: t.privateNotes, sourceUrl: t.sourceUrl,
        invitedAt: t.invitedAt, claimedAt: t.claimedAt,
      },
    } : {}),
    licenses: licenses
      .sort((a, b) => licenseStatusRank(a.status) - licenseStatusRank(b.status))
      .map((l) => ({
        id: l.id,
        program: l.program,
        licenseType: l.licenseType,
        course: l.course,
        status: l.status,
        current: isCurrentLicenseStatus(l.status),
        startDate: l.startDate,
        endDate: l.endDate,
      })),
    courses: courses.map((c) => ({
      id: c.id,
      program: c.program,
      course: c.course,
      startDate: c.startDate,
      venue: c.venue,
    })),
  };
}

// ─── Certifications on regular artist cards and profiles ─────────────────────

export type ArtistCertification = {
  program: string;
  label: string;
  course: string | null;
  current: boolean;
};

/**
 * Every credential held by these Artswrk accounts, keyed by user id. Used by
 * Browse Artists and the artist profile so a certified artist shows it
 * everywhere, not only on the directory. Never throws: before migration 0061
 * runs the tables don't exist, and that must not take Browse Artists down.
 */
export async function getCertificationsForUsers(userIds: number[]): Promise<Record<number, ArtistCertification[]>> {
  const ids = Array.from(new Set(userIds.filter((n) => Number.isFinite(n) && n > 0)));
  const out: Record<number, ArtistCertification[]> = {};
  if (!ids.length) return out;
  try {
    const db = await getDb();
    if (!db) return out;
    const rows = await db
      .select({
        userId: certifiedTeachers.userId,
        program: certifiedLicenses.program,
        course: certifiedLicenses.course,
        status: certifiedLicenses.status,
      })
      .from(certifiedLicenses)
      .innerJoin(certifiedTeachers, eq(certifiedTeachers.id, certifiedLicenses.teacherId))
      .where(and(inArray(certifiedTeachers.userId, ids), eq(certifiedTeachers.hidden, false)));
    for (const r of rows) {
      if (!r.userId) continue;
      const list = (out[r.userId] ??= []);
      const current = isCurrentLicenseStatus(r.status);
      const dupe = list.find((x) => x.program === r.program && (x.course ?? "") === (r.course ?? ""));
      if (dupe) { dupe.current ||= current; continue; }
      list.push({ program: r.program, label: certProgramLabel(r.program), course: r.course, current });
    }
    for (const list of Object.values(out)) list.sort((a, b) => Number(b.current) - Number(a.current));
  } catch (err) {
    console.warn("[certified] certifications lookup skipped:", (err as Error).message);
  }
  return out;
}

// ─── Per-artist unlock ($40) ──────────────────────────────────────────────────

export function clientHasPremium(u: { role?: string | null; planTier?: string | null } | null | undefined): boolean {
  return !!u && (u.role === "admin" || u.planTier === "client_premium" || u.planTier === "enterprise_subscription");
}

/**
 * Whether this studio bought a $40 unlock for this Artswrk artist — directly,
 * or for the certified profile the artist has since claimed. Never throws.
 */
export async function hasArtistUnlock(clientUserId: number, artistUserId: number): Promise<boolean> {
  try {
    const db = await getDb();
    if (!db) return false;
    const rows = await db.execute(sql`
      SELECT 1 FROM artist_unlocks au
      LEFT JOIN certified_teachers ct ON ct.id = au.certifiedTeacherId
      WHERE au.clientUserId = ${clientUserId}
        AND (au.artistUserId = ${artistUserId} OR ct.userId = ${artistUserId})
      LIMIT 1`);
    return ((rows[0] as unknown as any[]) ?? []).length > 0;
  } catch {
    return false;
  }
}

/** Whether this studio unlocked a certified teacher (or the account that claimed it). */
export async function hasTeacherUnlock(clientUserId: number, teacherId: number): Promise<boolean> {
  try {
    const db = await getDb();
    if (!db) return false;
    const rows = await db.execute(sql`
      SELECT 1 FROM artist_unlocks au
      WHERE au.clientUserId = ${clientUserId}
        AND (au.certifiedTeacherId = ${teacherId}
          OR au.artistUserId = (SELECT userId FROM certified_teachers WHERE id = ${teacherId}))
      LIMIT 1`);
    return ((rows[0] as unknown as any[]) ?? []).length > 0;
  } catch {
    return false;
  }
}

/** Called from checkout effects. Dedupes on the Stripe session id. */
export async function recordArtistUnlock(data: {
  clientUserId: number;
  artistUserId?: number | null;
  certifiedTeacherId?: number | null;
  stripeSessionId: string;
  stripePaymentIntentId?: string | null;
  amountCents: number;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    INSERT INTO artist_unlocks (clientUserId, artistUserId, certifiedTeacherId, stripeSessionId, stripePaymentIntentId, amountCents)
    VALUES (${data.clientUserId}, ${data.artistUserId ?? null}, ${data.certifiedTeacherId ?? null},
      ${data.stripeSessionId}, ${data.stripePaymentIntentId ?? null}, ${data.amountCents})
    ON DUPLICATE KEY UPDATE stripePaymentIntentId = COALESCE(stripePaymentIntentId, VALUES(stripePaymentIntentId))`);
}

// ─── Claim your profile ───────────────────────────────────────────────────────

const APP_ORIGIN = () => (process.env.VITE_APP_URL || "https://artswrk.com").replace(/\/+$/, "");

export function claimUrl(token: string): string {
  return `${APP_ORIGIN()}/claim/${token}`;
}

/** The teacher's claim token, created on first use. */
export async function ensureClaimToken(teacherId: number): Promise<string> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [t] = await db.select({ claimToken: certifiedTeachers.claimToken }).from(certifiedTeachers)
    .where(eq(certifiedTeachers.id, teacherId)).limit(1);
  if (t?.claimToken) return t.claimToken;
  const token = randomBytes(18).toString("base64url");
  await db.update(certifiedTeachers).set({ claimToken: token })
    .where(and(eq(certifiedTeachers.id, teacherId), isNull(certifiedTeachers.claimToken)));
  const [again] = await db.select({ claimToken: certifiedTeachers.claimToken }).from(certifiedTeachers)
    .where(eq(certifiedTeachers.id, teacherId)).limit(1);
  return again?.claimToken ?? token;
}

/** What the claim page shows before anyone signs in. No email, no private notes. */
export async function getClaimPreview(token: string) {
  const db = await getDb();
  if (!db || !token || token.length < 16) return null;
  const [t] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.claimToken, token)).limit(1);
  if (!t || t.hidden) return null;
  const full = await getCertifiedTeacher(t.id, { includeHidden: false, isAdmin: true });
  if (!full) return null;
  const programs = (t.programs ?? "").split(",").filter(Boolean);
  const e = t.email;
  const at = e.indexOf("@");
  return {
    firstName: t.firstName ?? "",
    lastName: t.lastName ?? "",
    name: [t.firstName, t.lastName].filter(Boolean).join(" "),
    // Shown so they know which inbox the profile is tied to; masked.
    emailHint: at > 1 ? `${e[0]}${"•".repeat(Math.min(6, at - 1))}${e.slice(at)}` : e,
    issuer: certIssuerName(programs),
    city: t.city, state: t.state, country: t.country,
    bio: t.bio, photo: t.photoUrl, credits: t.credits, styles: t.styles,
    claimed: !!t.userId,
    licenses: full.licenses.map(({ program, course, status, current }) => ({ program, course, status, current })),
  };
}

/** The email the claim page pre-fills. Only for the holder of the token. */
export async function getClaimEmail(token: string): Promise<string | null> {
  const db = await getDb();
  if (!db) return null;
  const [t] = await db.select({ email: certifiedTeachers.email }).from(certifiedTeachers)
    .where(eq(certifiedTeachers.claimToken, token)).limit(1);
  return t?.email ?? null;
}

/**
 * Attach a certified profile to an Artswrk account: tag affiliations, fill
 * only EMPTY profile fields from the curated profile (never overwrite what the
 * artist wrote), and deliver anything studios sent while it was unclaimed.
 * Returns false if another account already claimed it.
 */
export async function claimCertifiedTeacher(teacherId: number, userId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const [t] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.id, teacherId)).limit(1);
  if (!t) return false;
  if (t.userId && t.userId !== userId) return false;
  if (!t.userId) {
    await db.update(certifiedTeachers).set({ userId, claimedAt: new Date() })
      .where(and(eq(certifiedTeachers.id, t.id), isNull(certifiedTeachers.userId)));
  }

  const names = new Set(
    (t.programs ?? "").split(",").filter(Boolean)
      .map((k) => CERT_PROGRAMS.find((p) => p.key === k)?.affiliation)
      .filter((n): n is NonNullable<typeof n> => !!n),
  );
  for (const name of Array.from(names)) {
    await addArtistAffiliation(userId, await findOrCreateAffiliation(name));
  }

  const u = await getUserById(userId);
  if (u) {
    const fill: Record<string, unknown> = {};
    if (!u.bio && t.bio) fill.bio = t.bio;
    if (!u.profilePicture && t.photoUrl) fill.profilePicture = t.photoUrl;
    const town = [t.city, t.state && t.state !== "N/A" ? t.state : null].filter(Boolean).join(", ");
    if (!u.location && town) fill.location = town;
    if (!(u as any).userRole) fill.userRole = "Artist";
    if (Object.keys(fill).length) await db.update(users).set(fill as any).where(eq(users.id, userId));
  }

  await deliverPendingOutreach(t.id, userId);
  return true;
}

/** Studio messages written while the teacher was unclaimed become real threads. */
async function deliverPendingOutreach(teacherId: number, artistUserId: number) {
  const db = await getDb();
  if (!db) return;
  const pending = await db.select().from(studioOutreach)
    .where(and(eq(studioOutreach.certifiedTeacherId, teacherId), isNull(studioOutreach.deliveredAt)));
  for (const o of pending) {
    try {
      if (o.kind === "message" && o.message) {
        const convo = await getOrCreateConversation(o.clientUserId, artistUserId);
        await sendMessageToConversation({ conversationId: convo.id, senderUserId: o.clientUserId, content: o.message });
      }
      await db.update(studioOutreach).set({ deliveredAt: new Date(), artistUserId }).where(eq(studioOutreach.id, o.id));
    } catch (err) {
      console.error("[certified] could not deliver outreach", o.id, err);
    }
  }
}

/** Claim by the token in a claim link. Works whatever email the account uses. */
export async function claimByToken(token: string, userId: number): Promise<{ ok: boolean; reason?: string }> {
  const db = await getDb();
  if (!db) return { ok: false, reason: "unavailable" };
  const [t] = await db.select({ id: certifiedTeachers.id, userId: certifiedTeachers.userId })
    .from(certifiedTeachers).where(eq(certifiedTeachers.claimToken, token)).limit(1);
  if (!t) return { ok: false, reason: "not_found" };
  if (t.userId && t.userId !== userId) return { ok: false, reason: "claimed_by_other" };
  return { ok: await claimCertifiedTeacher(t.id, userId) };
}

/**
 * Claim any certified profile with this email for this Artswrk account.
 * Safe to call more than once. Never throws: a failure here must not block a
 * signup.
 */
export async function linkCertifiedTeacherByEmail(userId: number, email: string | null | undefined): Promise<number> {
  const e = normalizeCertEmail(email);
  if (!userId || !e) return 0;
  try {
    const db = await getDb();
    if (!db) return 0;
    const [t] = await db.select({ id: certifiedTeachers.id }).from(certifiedTeachers)
      .where(eq(certifiedTeachers.email, e)).limit(1);
    if (!t) return 0;
    return (await claimCertifiedTeacher(t.id, userId)) ? 1 : 0;
  } catch (err) {
    console.error("[certified] could not link certified profile", err);
    return 0;
  }
}

// ─── Studio outreach (Message / Invite to a Job) ─────────────────────────────

/** Emails to teachers who never signed up stay off until the team flips this. */
function outreachEmailsEnabled(): boolean {
  return process.env.CERTIFIED_OUTREACH_EMAILS === "true";
}

async function studioDisplayName(clientUserId: number): Promise<string> {
  const u = await getUserById(clientUserId) as any;
  return u?.clientCompanyName || [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.name || "A studio";
}

async function setCertifiedTeacherHidden(id: number, hidden: boolean, reason?: string) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db
    .update(certifiedTeachers)
    .set({ hidden, hiddenReason: hidden ? (reason ?? "Hidden by admin") : null })
    .where(eq(certifiedTeachers.id, id));
}

// ─── Router ───────────────────────────────────────────────────────────────────

/** Studios and admins only. Artists don't browse other teachers. */
const directoryProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  const u = ctx.user as any;
  if (u?.role !== "admin" && isArtistAccount(u)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "The certified teacher directory is for studios." });
  }
  return next();
});

const targetInput = z.object({
  certifiedTeacherId: z.number().int().optional(),
  artistUserId: z.number().int().optional(),
}).refine((v) => !!v.certifiedTeacherId !== !!v.artistUserId, "Pick one artist.");

/** A job of this studio's that's still taking applications. */
async function requireOwnLiveJob(clientUserId: number, jobId: number) {
  const job = await getJobById(jobId);
  if (!job || job.clientUserId !== clientUserId) throw new TRPCError({ code: "NOT_FOUND", message: "That job isn't one of yours." });
  if (!isJobPubliclyLive(job.requestStatus)) throw new TRPCError({ code: "BAD_REQUEST", message: "That job isn't open anymore." });
  return job;
}

export const certifiedRouter = router({
  list: directoryProcedure
    .input(z.object({
      group: z.enum(["certification", "faculty"]).default("certification"),
      search: z.string().max(100).optional(),
      place: z.string().max(100).optional(),
      program: z.enum(CERT_PROGRAM_KEYS as [string, ...string[]]).optional(),
      license: z.enum(["all", "current", "lapsed"]).default("all"),
      country: z.string().max(128).optional(),
      state: z.string().max(128).optional(),
      limit: z.number().int().min(1).max(100).default(48),
      offset: z.number().int().min(0).default(0),
    }))
    .query(({ input }) => listCertifiedTeachers(input)),

  places: directoryProcedure.query(() => getCertifiedPlaces()),

  get: directoryProcedure
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input, ctx }) => {
      const isAdmin = (ctx.user as any)?.role === "admin";
      const t = await getCertifiedTeacher(input.id, { includeHidden: isAdmin, isAdmin });
      if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "This teacher isn't in the directory." });
      return t;
    }),

  /** Credentials for a set of Artswrk accounts (Browse Artists cards). */
  forArtists: publicProcedure
    .input(z.object({ userIds: z.array(z.number().int()).max(200) }))
    .query(({ input }) => getCertificationsForUsers(input.userIds)),

  /**
   * Can this studio message the artist? Premium does; so does a $40 unlock for
   * this one artist. Inviting to a job is always free.
   */
  access: protectedProcedure
    .input(targetInput)
    .query(async ({ input, ctx }) => {
      const viewer = await getUserById(ctx.user.id) as any;
      const premium = clientHasPremium(viewer);
      const unlocked = premium ? false : input.certifiedTeacherId
        ? await hasTeacherUnlock(ctx.user.id, input.certifiedTeacherId)
        : await hasArtistUnlock(ctx.user.id, input.artistUserId!);
      return { premium, unlocked, canMessage: premium || unlocked, isAdmin: viewer?.role === "admin" };
    }),

  /** Stripe checkout for a one-time $40 unlock of one artist. */
  checkoutUnlock: protectedProcedure
    .input(z.object({
      certifiedTeacherId: z.number().int().optional(),
      artistUserId: z.number().int().optional(),
      returnPath: z.string().startsWith("/app/").max(200),
      origin: z.string().url(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (!!input.certifiedTeacherId === !!input.artistUserId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick one artist." });
      const viewer = await getUserById(ctx.user.id) as any;
      if (!viewer || isArtistAccount(viewer)) throw new TRPCError({ code: "FORBIDDEN", message: "Unlocks are for studios." });
      if (clientHasPremium(viewer)) return { url: null, already: true };
      const already = input.certifiedTeacherId
        ? await hasTeacherUnlock(viewer.id, input.certifiedTeacherId)
        : await hasArtistUnlock(viewer.id, input.artistUserId!);
      if (already) return { url: null, already: true };

      let artistName = "this artist";
      if (input.certifiedTeacherId) {
        const t = await getCertifiedTeacher(input.certifiedTeacherId);
        if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "This teacher isn't in the directory." });
        artistName = t.name;
      } else {
        const a = await getUserById(input.artistUserId!) as any;
        if (!a) throw new TRPCError({ code: "NOT_FOUND", message: "Artist not found." });
        artistName = certPublicName(a.firstName, a.lastName);
      }
      const { createArtistUnlockCheckoutSession } = await import("./stripe");
      const { url } = await createArtistUnlockCheckoutSession({
        origin: input.origin,
        userId: viewer.id,
        email: viewer.email ?? undefined,
        stripeCustomerId: viewer.stripeCustomerId ?? undefined,
        artistUserId: input.artistUserId,
        certifiedTeacherId: input.certifiedTeacherId,
        artistName,
        returnPath: input.returnPath,
      });
      return { url, already: false };
    }),

  /** Message a certified teacher. Claimed → a real thread; unclaimed → waits for the claim. */
  sendMessage: directoryProcedure
    .input(z.object({ certifiedTeacherId: z.number().int(), message: z.string().trim().min(1).max(5000) }))
    .mutation(async ({ input, ctx }) => {
      const viewer = await getUserById(ctx.user.id) as any;
      const ok = clientHasPremium(viewer) || await hasTeacherUnlock(ctx.user.id, input.certifiedTeacherId);
      if (!ok) throw new TRPCError({ code: "FORBIDDEN", message: "Upgrade to Premium or unlock this teacher to message them." });
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const [t] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.id, input.certifiedTeacherId)).limit(1);
      if (!t || t.hidden) throw new TRPCError({ code: "NOT_FOUND", message: "This teacher isn't in the directory." });

      if (t.userId) {
        const convo = await getOrCreateConversation(ctx.user.id, t.userId);
        await sendMessageToConversation({ conversationId: convo.id, senderUserId: ctx.user.id, content: input.message });
        return { delivered: true, conversationId: convo.id };
      }
      const [r] = await db.insert(studioOutreach).values({
        clientUserId: ctx.user.id, certifiedTeacherId: t.id, kind: "message", message: input.message,
      }) as any;
      if (outreachEmailsEnabled() && !t.emailOptOut) {
        const { sendCertifiedOutreachEmail } = await import("./email");
        const sent = await sendCertifiedOutreachEmail({
          to: t.email, firstName: t.firstName ?? "", studioName: await studioDisplayName(ctx.user.id),
          kind: "message", claimUrl: claimUrl(await ensureClaimToken(t.id)),
        }).catch(() => false);
        if (sent) await db.update(studioOutreach).set({ emailedAt: new Date() }).where(eq(studioOutreach.id, r.insertId));
      }
      return { delivered: false, conversationId: null };
    }),

  /** This studio's jobs that are still taking applications, for Invite to a Job. */
  myOpenJobs: directoryProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    const rows = await db.select({ id: jobs.id, title: jobs.title, slug: (jobs as any).slug, startDate: jobs.startDate, requestStatus: jobs.requestStatus })
      .from(jobs).where(eq(jobs.clientUserId, ctx.user.id)).orderBy(desc(jobs.id)).limit(50);
    return rows.filter((j) => isJobPubliclyLive(j.requestStatus)).map(({ requestStatus: _s, ...j }) => j);
  }),

  /** Invite to a Job. Free on every plan. One invite per artist per job. */
  inviteToJob: directoryProcedure
    .input(z.object({
      certifiedTeacherId: z.number().int().optional(),
      artistUserId: z.number().int().optional(),
      jobId: z.number().int(),
      origin: z.string().url(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (!!input.certifiedTeacherId === !!input.artistUserId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick one artist." });
      const job = await requireOwnLiveJob(ctx.user.id, input.jobId);
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      let artistUserId = input.artistUserId ?? null;
      let teacher: typeof certifiedTeachers.$inferSelect | undefined;
      if (input.certifiedTeacherId) {
        [teacher] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.id, input.certifiedTeacherId)).limit(1);
        if (!teacher || teacher.hidden) throw new TRPCError({ code: "NOT_FOUND", message: "This teacher isn't in the directory." });
        artistUserId = teacher.userId ?? null;
      }

      const dupe = await db.select({ id: studioOutreach.id }).from(studioOutreach).where(and(
        eq(studioOutreach.clientUserId, ctx.user.id), eq(studioOutreach.kind, "job_invite"), eq(studioOutreach.jobId, job.id),
        teacher ? eq(studioOutreach.certifiedTeacherId, teacher.id) : eq(studioOutreach.artistUserId, artistUserId!),
      )).limit(1);
      if (dupe.length) return { alreadyInvited: true };

      const [r] = await db.insert(studioOutreach).values({
        clientUserId: ctx.user.id, certifiedTeacherId: teacher?.id ?? null, artistUserId,
        kind: "job_invite", jobId: job.id, deliveredAt: artistUserId ? new Date() : null,
      }) as any;

      const studioName = await studioDisplayName(ctx.user.id);
      const email = await import("./email");
      let sent = false;
      if (artistUserId) {
        const a = await getUserById(artistUserId) as any;
        if (a?.email) sent = await email.sendJobInviteEmail({
          to: a.email, firstName: a.firstName ?? "", studioName, jobTitle: job.title, jobUrl: jobUrl(job as any, input.origin),
        }).catch(() => false);
      } else if (teacher && outreachEmailsEnabled() && !teacher.emailOptOut) {
        sent = await email.sendCertifiedOutreachEmail({
          to: teacher.email, firstName: teacher.firstName ?? "", studioName, kind: "job_invite",
          jobTitle: job.title, claimUrl: claimUrl(await ensureClaimToken(teacher.id)),
        }).catch(() => false);
      }
      if (sent) await db.update(studioOutreach).set({ emailedAt: new Date() }).where(eq(studioOutreach.id, r.insertId));
      return { alreadyInvited: false };
    }),

  // ── Claim your profile ──────────────────────────────────────────────────────

  claimPreview: publicProcedure
    .input(z.object({ token: z.string().min(16).max(64) }))
    .query(async ({ input }) => {
      const p = await getClaimPreview(input.token);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "This link has expired or was already used." });
      return { ...p, email: await getClaimEmail(input.token) };
    }),

  claim: protectedProcedure
    .input(z.object({ token: z.string().min(16).max(64) }))
    .mutation(async ({ input, ctx }) => {
      const r = await claimByToken(input.token, ctx.user.id);
      if (!r.ok) {
        throw new TRPCError({
          code: r.reason === "claimed_by_other" ? "CONFLICT" : "NOT_FOUND",
          message: r.reason === "claimed_by_other"
            ? "This profile was already claimed by another account. Email contact@artswrk.com and we'll sort it out."
            : "This link has expired or was already used.",
        });
      }
      return { ok: true };
    }),

  // ── Admin: curated invite queue ─────────────────────────────────────────────

  /** Everyone in a program, with review and invite state, for the admin queue. */
  adminQueue: adminProcedure
    .input(z.object({ program: z.enum(CERT_PROGRAM_KEYS as [string, ...string[]]).default("bdc-faculty") }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return [];
      const rows = await db
        .select({
          id: certifiedTeachers.id, email: certifiedTeachers.email, firstName: certifiedTeachers.firstName,
          lastName: certifiedTeachers.lastName, city: certifiedTeachers.city, state: certifiedTeachers.state,
          photo: certifiedTeachers.photoUrl, bio: certifiedTeachers.bio, styles: certifiedTeachers.styles,
          sourceUrl: certifiedTeachers.sourceUrl, privateNotes: certifiedTeachers.privateNotes,
          userId: certifiedTeachers.userId, approvedAt: certifiedTeachers.approvedAt,
          invitedAt: certifiedTeachers.invitedAt, claimedAt: certifiedTeachers.claimedAt,
          claimToken: certifiedTeachers.claimToken, hidden: certifiedTeachers.hidden,
        })
        .from(certifiedTeachers)
        .where(sql`FIND_IN_SET(${input.program}, ${certifiedTeachers.programs}) > 0`)
        .orderBy(asc(certifiedTeachers.lastName), asc(certifiedTeachers.firstName));
      return rows.map(({ claimToken, ...r }) => ({
        ...r,
        // Everyone is reviewed first, including faculty who already have an
        // account: approval is what puts them on the Master faculty page.
        stage: !r.approvedAt ? "needs_review" : r.userId ? "on_artswrk" : r.invitedAt ? "invited" : "approved",
        claimUrl: claimToken ? claimUrl(claimToken) : null,
      }));
    }),

  /** Fix a curated profile before approving it. Empty strings clear a field. */
  adminUpdateProfile: adminProcedure
    .input(z.object({
      id: z.number().int(),
      firstName: z.string().max(128).optional(),
      lastName: z.string().max(128).optional(),
      city: z.string().max(128).optional(),
      state: z.string().max(128).optional(),
      bio: z.string().max(5000).optional(),
      photoUrl: z.string().max(2000).optional(),
      credits: z.string().max(5000).optional(),
      styles: z.string().max(512).optional(),
    }))
    .mutation(async ({ input }) => {
      const { id, ...rest } = input;
      const set = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined).map(([k, v]) => [k, (v as string).trim() || null]));
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      if (Object.keys(set).length) await db.update(certifiedTeachers).set(set as any).where(eq(certifiedTeachers.id, id));
      return { ok: true };
    }),

  /**
   * Approve a curated profile: it becomes visible to studios and gets a claim
   * link. Nothing is emailed — the team sends the invite.
   */
  adminApprove: adminProcedure
    .input(z.object({ id: z.number().int(), approved: z.boolean().default(true) }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      await db.update(certifiedTeachers)
        .set(input.approved ? { approvedAt: new Date(), approvedByUserId: ctx.user.id } : { approvedAt: null, approvedByUserId: null })
        .where(eq(certifiedTeachers.id, input.id));
      const token = input.approved ? await ensureClaimToken(input.id) : null;
      return { claimUrl: token ? claimUrl(token) : null };
    }),

  /** The team sent the invite by hand: record it so the queue moves on. */
  adminMarkInvited: adminProcedure
    .input(z.object({ ids: z.array(z.number().int()).min(1).max(500) }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      await db.update(certifiedTeachers)
        .set({ invitedAt: new Date(), inviteCount: sql`${certifiedTeachers.inviteCount} + 1` })
        .where(and(inArray(certifiedTeachers.id, input.ids), isNotNull(certifiedTeachers.approvedAt)));
      return { ok: true };
    }),

  /** Ready-to-paste invite for one teacher (subject, text and claim link). */
  adminInviteText: adminProcedure
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input }) => {
      const t = await getCertifiedTeacher(input.id, { includeHidden: true, isAdmin: true });
      if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      const link = claimUrl(await ensureClaimToken(input.id));
      const issuer = certIssuerName(t.programs);
      const credential = t.programs.includes("bdc-faculty") ? "BDC Faculty" : `${issuer} Certified Teacher`;
      const { renderCertifiedClaimEmail } = await import("./email");
      const { subject } = renderCertifiedClaimEmail({ firstName: "", issuer, credentialLine: credential, claimUrl: link });
      const first = t.name.split(" ")[0];
      if (t.artistUserId) {
        // Already on Artswrk: nothing to claim, the badge is on their profile.
        const profile = `${APP_ORIGIN()}/app/profile`;
        return {
          to: t.admin?.email ?? "",
          subject: `We added your ${credential} badge on Artswrk`,
          body: `Hi ${first},\n\nYour ${credential} badge is now on your Artswrk profile, so studios looking for verified teachers can find you first.\n\nTake a look:\n${profile}\n\nBest,\nRamita`,
          claimUrl: profile,
        };
      }
      return {
        to: t.admin?.email ?? "",
        subject,
        body: `Hi ${first},\n\nWe built your Artswrk profile with your ${credential} badge, so studios looking for verified teachers can find and book you.\n\nTake a look, fix anything you like, and set a password (about a minute):\n${link}\n\nBest,\nRamita`,
        claimUrl: link,
      };
    }),

  /** Admin: hide a teacher (removal request, test account) or show them again. */
  setHidden: adminProcedure
    .input(z.object({ id: z.number().int(), hidden: z.boolean(), reason: z.string().max(256).optional() }))
    .mutation(async ({ input }) => {
      await setCertifiedTeacherHidden(input.id, input.hidden, input.reason);
      return { ok: true };
    }),

  /** Admin: link a profile to an account that uses a different email. */
  adminLinkToUser: adminProcedure
    .input(z.object({ id: z.number().int(), userId: z.number().int() }))
    .mutation(async ({ input }) => {
      const ok = await claimCertifiedTeacher(input.id, input.userId);
      if (!ok) throw new TRPCError({ code: "CONFLICT", message: "Already linked to a different account." });
      return { ok };
    }),
});
