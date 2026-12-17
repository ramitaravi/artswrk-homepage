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
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc";
import { addArtistAffiliation, findOrCreateAffiliation, getDb } from "./db";
import { certifiedCourses, certifiedLicenses, certifiedTeachers } from "../drizzle/schema";
import { isArtistAccount } from "@shared/accountRole";
import {
  CERT_PROGRAMS,
  CERT_PROGRAM_KEYS,
  certPublicName,
  isCurrentLicenseStatus,
  licenseStatusRank,
  normalizeCertEmail,
} from "@shared/certified";

const PASSED_COURSE_RESULTS = ["pass", "complete", "completed"];

type ListInput = {
  search?: string;
  program?: string;
  license?: "all" | "current" | "lapsed";
  country?: string;
  state?: string;
  limit: number;
  offset: number;
};

function listConditions(input: ListInput, opts: { skipProgram?: boolean } = {}): SQL[] {
  const c: SQL[] = [eq(certifiedTeachers.hidden, false)];
  if (input.country) c.push(eq(certifiedTeachers.country, input.country));
  if (input.state) c.push(eq(certifiedTeachers.state, input.state));
  if (input.license === "current") c.push(eq(certifiedTeachers.isCurrent, true));
  if (input.license === "lapsed") c.push(eq(certifiedTeachers.isCurrent, false));
  if (!opts.skipProgram && input.program) {
    c.push(sql`FIND_IN_SET(${input.program}, ${certifiedTeachers.programs}) > 0`);
  }
  const q = input.search?.trim();
  if (q) {
    const like_ = `%${q}%`;
    c.push(or(
      like(certifiedTeachers.firstName, like_),
      like(certifiedTeachers.lastName, like_),
      like(certifiedTeachers.city, like_),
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
    })
    .from(certifiedTeachers)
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
    .where(eq(certifiedTeachers.hidden, false));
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

export async function getCertifiedTeacher(id: number, opts: { includeHidden?: boolean } = {}) {
  const db = await getDb();
  if (!db) return null;
  const [t] = await db.select().from(certifiedTeachers).where(eq(certifiedTeachers.id, id)).limit(1);
  if (!t || (t.hidden && !opts.includeHidden)) return null;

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

/**
 * Claim any certified profile with this email for this Artswrk account, and
 * tag the account with the matching affiliations. Safe to call more than once.
 * Never throws: a failure here must not block a signup.
 */
export async function linkCertifiedTeacherByEmail(userId: number, email: string | null | undefined): Promise<number> {
  const e = normalizeCertEmail(email);
  if (!userId || !e) return 0;
  try {
    const db = await getDb();
    if (!db) return 0;
    const [t] = await db
      .select({ id: certifiedTeachers.id, programs: certifiedTeachers.programs, userId: certifiedTeachers.userId })
      .from(certifiedTeachers)
      .where(eq(certifiedTeachers.email, e))
      .limit(1);
    if (!t) return 0;
    if (t.userId && t.userId !== userId) return 0; // already claimed by another account
    if (!t.userId) {
      await db
        .update(certifiedTeachers)
        .set({ userId, claimedAt: new Date() })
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
    return 1;
  } catch (err) {
    console.error("[certified] could not link certified profile", err);
    return 0;
  }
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

export const certifiedRouter = router({
  list: directoryProcedure
    .input(z.object({
      search: z.string().max(100).optional(),
      program: z.enum(CERT_PROGRAM_KEYS as [string, ...string[]]).optional(),
      license: z.enum(["all", "current", "lapsed"]).default("all"),
      country: z.string().max(128).optional(),
      state: z.string().max(128).optional(),
      limit: z.number().int().min(1).max(100).default(50),
      offset: z.number().int().min(0).default(0),
    }))
    .query(({ input }) => listCertifiedTeachers(input)),

  places: directoryProcedure.query(() => getCertifiedPlaces()),

  get: directoryProcedure
    .input(z.object({ id: z.number().int() }))
    .query(async ({ input, ctx }) => {
      const t = await getCertifiedTeacher(input.id, { includeHidden: (ctx.user as any)?.role === "admin" });
      if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "This teacher isn't in the directory." });
      return t;
    }),

  /** Admin: hide a teacher (removal request, test account) or show them again. */
  setHidden: adminProcedure
    .input(z.object({ id: z.number().int(), hidden: z.boolean(), reason: z.string().max(256).optional() }))
    .mutation(async ({ input }) => {
      await setCertifiedTeacherHidden(input.id, input.hidden, input.reason);
      return { ok: true };
    }),
});
