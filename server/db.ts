import { and, asc, desc, eq, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { buildJobSlug } from "@shared/jobUrl";
import { LATE_CANCELLATION_HOURS } from "@shared/bookingEdits";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { BookingPeriod, ClientCompany, EnterpriseJobUnlock, InsertClientCompany, InsertEnterpriseJobUnlock, InsertUser, affiliations, artistResumes, benefits, bookingPeriods, bookings, clientCompanies, conversations, enterpriseJobUnlocks, interestedArtists, jobs, masterArtistTypes, masterServiceTypes, masterStyleTypes, messages, payments, premiumJobInterestedArtists, premiumJobs, reimbursements, savedArtists, userAffiliations, users } from "../drizzle/schema";
import { ENV } from './_core/env';
import { extractCity, DEFAULT_RADIUS_MILES } from "../shared/location";
import { easternDateTimeToUtc, utcDateString } from "../shared/adminBookingSchedule";
import { reminderWindow, periodReminderDueSql, periodReminderIsTodaySql, easternDateString } from "./reminderWindow";
import { planTierMatchesUserRole } from "../shared/accountRole";
import { processingFeeFor } from "../shared/bookingRates";

let _db: ReturnType<typeof drizzle> | null = null;

/**
 * Wrap a raw-SQL date/timestamp column so it comes back as an unambiguous
 * UTC ISO-8601 string, e.g. "2026-08-26T21:00:00.000Z", instead of a bare
 * "YYYY-MM-DD HH:MM:SS" string.
 *
 * Raw `db.execute()` queries bypass drizzle's typed column mapping, so date
 * columns come back as plain driver strings with no timezone marker.
 * Browsers parse that bare space-separated format as LOCAL time (no 'T', no
 * 'Z'), so without this wrapper a value that's already correctly stored as
 * true UTC (see the pool setup below — `timezone: "Z"` + `SET time_zone =
 * '+00:00'` on every connection make that true for both drizzle's typed
 * queries and raw ones) gets silently reinterpreted by the client as its own
 * local time. This must NOT also CONVERT_TZ the value — the pool already
 * guarantees the column reads back as true UTC, so converting it again here
 * double-shifts it by the DB host's session offset.
 */
function utcIsoSql(column: string): string {
  return `DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.000Z')`;
}

/**
 * Normalize a social/web link a user typed into a real, clickable URL before
 * it's stored — instead of blocking the save with a format error. Accepts
 * whatever people naturally type (a bare handle, "@handle", "www.site.com",
 * a full URL) and returns a real https:// URL, or the trimmed input
 * unchanged if it doesn't look like anything we can safely turn into one
 * (kept as-is rather than mangled into a broken link).
 *
 * Exported so a one-time backfill script can run this exact same logic
 * against existing un-normalized rows, not just new saves.
 */
export function normalizeSocialLink(raw: string, platform: "instagram" | "tiktok" | "youtube" | "website" | "portfolio"): string {
  const value = raw.trim();
  if (!value) return value;

  if (platform === "instagram" || platform === "tiktok") {
    // Already a real URL — leave it alone.
    if (/^https?:\/\//i.test(value)) return value;
    // A bare handle, with or without a leading @ — build the real profile URL.
    // Instagram URLs are instagram.com/handle; TikTok's are tiktok.com/@handle.
    const handle = value.replace(/^@/, "").trim();
    if (!/^[\w.]+$/.test(handle)) return value; // doesn't look like a handle — leave untouched
    return platform === "instagram" ? `https://instagram.com/${handle}` : `https://www.tiktok.com/@${handle}`;
  }

  // website / portfolio / youtube: generic URLs
  if (/^https?:\/\//i.test(value)) return value;
  // Looks like a bare domain (has a dot, no spaces) — add the scheme.
  if (/^[\w.-]+\.[a-z]{2,}(\/.*)?$/i.test(value)) return `https://${value}`;
  return value; // not URL-shaped — leave untouched rather than guess
}

// Groups of planTier values equivalent to the old userRole = "Artist" / "Client"
// checks (Client included enterprise accounts too, since `enterprise` was only
// ever a boolean overlay on a Client row — never its own userRole value).
export const ARTIST_PLAN_TIERS = ["artist_free", "artist_basic", "artist_pro"] as const;
export const CLIENT_PLAN_TIERS = ["client_on_demand", "client_premium", "enterprise_on_demand", "enterprise_subscription"] as const;

async function assertPlanTierCompatibleWithUserRole(userId: number, planTier: string): Promise<void> {
  const user = await getUserById(userId);
  if (!user) throw new Error("User not found");
  if (!planTierMatchesUserRole({ userRole: user.userRole, planTier })) {
    throw new Error(`Cannot assign ${planTier} to a ${user.userRole} account.`);
  }
}

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      // Two things have to agree for jobs.startDate/endDate (MySQL
      // `timestamp` columns) to round-trip correctly, and previously
      // neither was pinned down:
      //   1. `timezone: "Z"` — makes the mysql2 driver always convert JS
      //      Date <-> wire values assuming UTC, instead of the default
      //      "local" mode, which ties conversion to whatever
      //      `process.env.TZ` happens to be on *whichever* server
      //      process/pod handled the request.
      //   2. `SET time_zone = '+00:00'` on every pooled connection — makes
      //      MySQL's own session interpret the wall-clock text the driver
      //      sends/receives as UTC too. Without this, MySQL falls back to
      //      its "SYSTEM" session default (the DB host's OS timezone,
      //      unrelated to the app), so (1) alone is not enough: the driver
      //      would format a value assuming UTC while MySQL reinterprets
      //      those same digits in a different zone, silently shifting the
      //      stored/read instant by the mismatch between the two.
      // Together these make date round-trips independent of the app
      // server's ambient TZ *and* the DB host's ambient TZ.
      const pool = mysql.createPool({ uri: process.env.DATABASE_URL, timezone: "Z" });
      pool.on("connection", (connection) => {
        connection.query("SET time_zone = '+00:00'");
      });
      // `as any`: pnpm resolves this file's direct `mysql2/promise` import and
      // drizzle-orm's internal `mysql2` dependency to structurally-identical
      // but nominally-distinct `Pool` types (TS sees them as unrelated
      // classes) — a harmless cross-package type-identity artifact, not a
      // real runtime mismatch.
      _db = drizzle({ client: pool as any });
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  try {
    const values: InsertUser = {
      openId: user.openId,
    };
    const updateSet: Record<string, unknown> = {};

    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];

    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };

    textFields.forEach(assignNullable);

    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = 'admin';
      updateSet.role = 'admin';
    }
    // IMPORTANT: When role is not explicitly provided, do NOT include role in updateSet.
    // This preserves manually-set admin roles from being overwritten on each login.
    // The INSERT default is 'user', but ON DUPLICATE KEY UPDATE will only touch role
    // if it was explicitly set above.

    if (!values.lastSignedIn) {
      values.lastSignedIn = new Date();
    }

    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }

    await db.insert(users).values(values).onDuplicateKeyUpdate({
      set: updateSet,
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);

  return result.length > 0 ? result[0] : undefined;
}

const PAID_PLAN_TIERS = ["artist_basic", "artist_pro", "client_premium", "enterprise_subscription"];

/**
 * Why an account can't be deactivated yet, or null if it can. Admins must lose
 * admin access first, and anyone on a paid plan must be moved to free first —
 * deactivating doesn't touch Stripe, so they would keep being charged.
 */
export function deactivationBlocker(user: {
  role: string | null; openId: string; deactivatedAt: Date | null; planTier: string | null;
  artswrkPro: boolean | null; artswrkBasic: boolean | null; clientPremium: boolean | null; enterprisePlan: string | null;
}): string | null {
  if (user.deactivatedAt) return "This account is already deactivated.";
  if (user.role === "admin" || (ENV.ownerOpenId && user.openId === ENV.ownerOpenId)) {
    return "This account has admin access. Remove admin access first.";
  }
  const paid = (user.planTier != null && PAID_PLAN_TIERS.includes(user.planTier))
    || !!user.artswrkPro || !!user.artswrkBasic || !!user.clientPremium || user.enterprisePlan === "subscriber";
  if (paid) {
    return "This account is on a paid plan. Cancel the subscription in Stripe and set their plan to Free first, so they stop being charged.";
  }
  return null;
}

/**
 * Admin action for account deletion requests. Scrubs personal details, blocks
 * sign-in (see sdk.authenticateRequest and the OAuth callback) and blocks all
 * email to the old address, while keeping bookings, payments and messages —
 * those are business records and other people's history too. Irreversible.
 */
export async function deactivateUser(userId: number, deactivatedBy: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return { ok: false, reason: "User not found." };
  const blocker = deactivationBlocker(user);
  if (blocker) return { ok: false, reason: blocker };

  // Block the address before it's removed from the row, so nothing that still
  // holds it (a queued send, a Brevo list) can mail them after this.
  const email = (user.email ?? "").trim().toLowerCase();
  if (email) {
    await db.execute(sql`
      INSERT INTO email_suppressions (email, source, scope, reason)
      VALUES (${email}, 'inapp', 'global', 'account deactivated')
      ON DUPLICATE KEY UPDATE reason = 'account deactivated', updatedAt = NOW()`);
  }

  await db.update(users).set({
    deactivatedAt: new Date(),
    deactivatedBy: deactivatedBy.slice(0, 128),
    email: null,
    passwordHash: null,
    firstName: "Deleted",
    lastName: "user",
    name: "Deleted user",
    slug: null,
    profilePicture: null,
    phoneNumber: null,
    bio: null,
    pronouns: null,
    tagline: null,
    credits: null,
    location: null,
    locationLat: null,
    locationLng: null,
    locationCity: null,
    locationState: null,
    locationCountry: null,
    locationPlaceId: null,
    portfolio: null,
    website: null,
    instagram: null,
    tiktok: null,
    youtube: null,
    resumes: null,
    videos: null,
    mediaPhotos: null,
    resumeFiles: null,
    artistBusinessName: null,
    clientCompanyName: null,
    enterpriseLogoUrl: null,
    enterpriseDescription: null,
    priorityList: false,
  }).where(eq(users.id, userId));

  return { ok: true };
}

// ── Artswrk-specific queries ──────────────────────────────────────────────────

export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .orderBy(desc(users.bubbleSourcePresent), desc(users.updatedAt), desc(users.id))
    .limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getUserByBubbleId(bubbleId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(users)
    .where(eq(users.bubbleId, bubbleId))
    .orderBy(desc(users.bubbleSourcePresent), desc(users.updatedAt), desc(users.id))
    .limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getAllUsers(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(users).limit(limit).offset(offset);
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

// ── Job queries ──────────────────────────────────────────────────────────────

/**
 * Get all jobs for a given local user ID, ordered by most recently created.
 */
export async function getJobsByUserId(
  userId: number,
  limit = 50,
  offset = 0,
  statusFilter?: string[]
) {
  const db = await getDb();
  if (!db) return [];

  const conditions = [eq(jobs.clientUserId, userId)];
  if (statusFilter && statusFilter.length > 0) {
    // Build OR conditions for each status
    const statusConditions = statusFilter.map(s => eq(jobs.requestStatus, s));
    conditions.push(or(...statusConditions)!);
  }

  // Each job's OWN company (via clientCompanyId), falling back to the
  // poster's personal clientCompanyName/profilePicture for jobs posted
  // without a company selected. Never derive this from anything other
  // than the job's own row — that was the bug (every card showed whichever
  // company tab happened to be selected in the UI).
  const rows = await db
    .select({
      job: jobs,
      companyName: sql<string | null>`COALESCE(${clientCompanies.name}, ${users.clientCompanyName})`,
      companyLogo: sql<string | null>`COALESCE(${clientCompanies.logo}, ${users.profilePicture})`,
      applicantCount: sql<number>`(SELECT COUNT(*) FROM interested_artists ia WHERE ia.jobId = ${jobs.id})`,
    })
    .from(jobs)
    .leftJoin(clientCompanies, eq(jobs.clientCompanyId, clientCompanies.id))
    .leftJoin(users, eq(jobs.clientUserId, users.id))
    .where(and(...conditions))
    .orderBy(desc(jobs.id))
    .limit(limit)
    .offset(offset);

  return rows.map((r) => ({ ...r.job, companyName: r.companyName, companyLogo: r.companyLogo, applicantCount: Number(r.applicantCount) }));
}

/**
 * Get job stats for a user (counts by status).
 */
export async function getJobStatsByUserId(userId: number) {
  const db = await getDb();
  if (!db) return { total: 0, active: 0, confirmed: 0, completed: 0 };

  const result = await db
    .select({
      requestStatus: jobs.requestStatus,
      count: sql<number>`COUNT(*)`
    })
    .from(jobs)
    .where(eq(jobs.clientUserId, userId))
    .groupBy(jobs.requestStatus);

  const stats = { total: 0, active: 0, confirmed: 0, completed: 0 };
  for (const row of result) {
    const count = Number(row.count);
    stats.total += count;
    if (row.requestStatus === 'Active') stats.active += count;
    if (row.requestStatus === 'Confirmed') stats.confirmed += count;
    if (row.requestStatus === 'Completed') stats.completed += count;
  }
  return stats;
}

/**
 * Get all public (active) jobs for the /jobs listing page.
 */
export async function getPublicJobs(limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select()
    .from(jobs)
    .where(or(
      eq(jobs.requestStatus, 'Active'),
      eq(jobs.requestStatus, 'Confirmed'),
    ))
    // bubbleCreatedAt is only set for jobs migrated from Bubble; natively-posted
    // jobs have it NULL, which MySQL sorts last under `ORDER BY ... DESC`, so
    // new jobs never surfaced. Fall back to createdAt (always populated) for
    // native jobs while keeping the true historical order for migrated ones.
    .orderBy(desc(sql`COALESCE(${jobs.bubbleCreatedAt}, ${jobs.createdAt})`))
    .limit(limit)
    .offset(offset);
}

/**
 * Public job listings enriched with client info (company name + avatar).
 * Used by the /jobs listing page and the SEO job detail page.
 */
export async function getPublicJobsEnriched(
  limit = 100,
  offset = 0,
  filters?: {
    artistType?: string;
    serviceType?: string;
    locationQuery?: string;
    locationLat?: number;
    locationLng?: number;
    radiusMiles?: number;
  }
): Promise<{
  id: number;
  slug: string | null;
  title: string | null;
  requestStatus: string | null;
  startDate: string | null;
  endDate: string | null;
  dateType: string | null;
  isHourly: boolean | null;
  openRate: boolean | null;
  artistHourlyRate: number | null;
  clientHourlyRate: number | null;
  locationAddress: string | null;
  locationLat: string | null;
  locationLng: string | null;
  description: string | null;
  direct: boolean | null;
  bubbleCreatedAt: Date | null;
  // joined from users
  clientCompanyName: string | null;
  clientName: string | null;
  clientProfilePicture: string | null;
}[]> {
  const db = await getDb();
  if (!db) return [];

  // Build WHERE clauses — mirrors the live Bubble "Search for Requests":
  // Request Status = Active, direct? = "no". (Bubble does not include
  // "Submissions Paused" here — verified against the Bubble editor.)
  const whereClauses: string[] = [
    "j.requestStatus = 'Active'",
    "(j.direct IS NULL OR j.direct = 0)",
  ];

  // Artist type / service type: match Bubble's real ID-based equality
  // (bubbleArtistTypeId / masterServiceTypeId), not a description-text guess.
  // The client sends the option's bubbleId as the filter value.
  if (filters?.serviceType) {
    const escaped = filters.serviceType.replace(/'/g, "''");
    whereClauses.push(`j.masterServiceTypeId = '${escaped}'`);
  } else if (filters?.artistType) {
    const escaped = filters.artistType.replace(/'/g, "''");
    whereClauses.push(`j.bubbleArtistTypeId = '${escaped}'`);
  }

  // Text location match. `extractCity` is shared with the artist search and the
  // client, so "123 Main St, New York, NY 10030, USA" and "New York, NY" both
  // reduce to the same city term. Matches the structured locationCity column
  // first, then the raw address/description for rows without one.
  //
  // Skipped entirely when coordinates are present: the radius filter below is
  // strictly better, and AND-ing a city string on top of it would drop every
  // nearby job in a neighbouring town.
  const hasCoords = filters?.locationLat !== undefined && filters?.locationLng !== undefined;
  if (filters?.locationQuery && !hasCoords) {
    const city = extractCity(filters.locationQuery);
    const escaped = city.replace(/'/g, "''");
    whereClauses.push(
      `(j.locationCity LIKE '%${escaped}%' OR j.locationAddress LIKE '%${escaped}%' OR j.description LIKE '%${escaped}%')`
    );
  }

  // Haversine distance filter when lat/lng provided
  let distanceSelect = '';
  if (filters?.locationLat !== undefined && filters?.locationLng !== undefined) {
    const lat = filters.locationLat;
    const lng = filters.locationLng;
    const radius = filters.radiusMiles ?? DEFAULT_RADIUS_MILES;
    // LEAST(1, …) guards acos against floating-point drift past 1.0 for a
    // point that coincides exactly with the search centre, which returns NULL.
    const haversine = `(3959 * acos(LEAST(1, cos(radians(${lat})) * cos(radians(CAST(j.locationLat AS DECIMAL(10,6)))) * cos(radians(CAST(j.locationLng AS DECIMAL(10,6))) - radians(${lng})) + sin(radians(${lat})) * sin(radians(CAST(j.locationLat AS DECIMAL(10,6)))))))`;
    distanceSelect = `, ${haversine} AS distanceMiles`;

    const withinRadius = `(j.locationLat IS NOT NULL AND j.locationLng IS NOT NULL AND ${haversine} <= ${radius})`;

    // Jobs posted before Places capture (and migrated Bubble rows) have no
    // coordinates. Excluding them outright would empty the board for anyone
    // searching a location, so they fall back to a city-text match until the
    // geocode backfill fills them in.
    const cityTerm = extractCity(filters.locationQuery ?? "").replace(/'/g, "''");
    if (cityTerm) {
      whereClauses.push(
        `(${withinRadius} OR ((j.locationLat IS NULL OR j.locationLng IS NULL) AND (j.locationCity LIKE '%${cityTerm}%' OR j.locationAddress LIKE '%${cityTerm}%' OR j.description LIKE '%${cityTerm}%')))`
      );
    } else {
      whereClauses.push(withinRadius);
    }
  }

  const whereSQL = whereClauses.join(' AND ');
  const rows = await db.execute(
    `SELECT j.id, j.slug, j.title, j.requestStatus,
       ${utcIsoSql('j.startDate')} AS startDate, ${utcIsoSql('j.endDate')} AS endDate,
       j.dateType,
       j.isHourly, j.openRate, j.artistHourlyRate, j.clientHourlyRate,
       j.locationAddress, j.locationLat, j.locationLng,
       j.description, j.direct, j.bubbleCreatedAt,
       j.masterServiceTypeId,
       j.isBoosted, j.boostEndDate
       ${distanceSelect},
       COALESCE(c.name, u.clientCompanyName) as clientCompanyName,
       COALESCE(
         NULLIF(TRIM(CONCAT(COALESCE(u.firstName,''), ' ', COALESCE(u.lastName,''))), ''),
         u.name
       ) as clientName,
       COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) as clientProfilePicture
     FROM jobs j
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE ${whereSQL}
     ORDER BY (j.isBoosted = 1 AND (j.boostEndDate IS NULL OR j.boostEndDate > NOW())) DESC, COALESCE(j.bubbleCreatedAt, j.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Get a single public job by ID enriched with client info.
 * Used for the SEO job detail page.
 */
export async function getJobDetailById(id: number): Promise<{
  id: number;
  slug: string | null;
  title: string | null;
  requestStatus: string | null;
  startDate: string | null;
  endDate: string | null;
  dateType: string | null;
  dateDetails: string | null;
  isHourly: boolean | null;
  openRate: boolean | null;
  artistHourlyRate: number | null;
  clientHourlyRate: number | null;
  locationAddress: string | null;
  locationLat: string | null;
  locationLng: string | null;
  description: string | null;
  direct: boolean | null;
  bubbleCreatedAt: Date | null;
  clientUserId: number | null;
  clientCompanyName: string | null;
  clientName: string | null;
  clientProfilePicture: string | null;
} | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.execute(
    `SELECT j.id, j.slug, j.title, j.requestStatus,
       ${utcIsoSql('j.startDate')} AS startDate, ${utcIsoSql('j.endDate')} AS endDate,
       j.dateType, j.dateDetails,
       j.isHourly, j.openRate, j.artistHourlyRate, j.clientHourlyRate,
       j.locationAddress, j.locationLat, j.locationLng,
       j.description, j.direct, j.bubbleCreatedAt, j.clientUserId,
       COALESCE(c.name, u.clientCompanyName) as clientCompanyName,
       COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.firstName,''), ' ', COALESCE(u.lastName,''))), ''), u.name) as clientName,
       COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) as clientProfilePicture
     FROM jobs j
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE j.id = ${id}
     LIMIT 1`
  );
  const result = (rows[0] as unknown as any[])[0];
  return result ?? null;
}

/**
 * Get a logged-in artist's applications (interested_artists) with job info.
 */
export async function getArtistJobApplications(artistUserId: number, limit = 50, offset = 0): Promise<{
  id: number;
  status: string | null;
  createdAt: Date | null;
  jobId: number | null;
  title: string | null;
  description: string | null;
  locationAddress: string | null;
  startDate: string | null;
  dateType: string | null;
  isHourly: boolean | null;
  openRate: boolean | null;
  artistHourlyRate: number | null;
  clientHourlyRate: number | null;
  requestStatus: string | null;
  clientCompanyName: string | null;
  clientProfilePicture: string | null;
}[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT ia.id, ia.status, ia.createdAt, ia.jobId,
       j.title, j.description, j.locationAddress, ${utcIsoSql('j.startDate')} AS startDate, j.dateType,
       j.isHourly, j.openRate, j.artistHourlyRate, j.clientHourlyRate,
       j.requestStatus,
       COALESCE(c.name, u.clientCompanyName) as clientCompanyName,
       COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) as clientProfilePicture
     FROM interested_artists ia
     JOIN jobs j ON ia.jobId = j.id
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE ia.artistUserId = ${artistUserId}
     ORDER BY ia.createdAt DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: get a single job by ID with full client info.
 */
export async function getAdminJobById(jobId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.execute(
    `SELECT j.*,
       u.firstName AS clientFirstName, u.lastName AS clientLastName,
       u.name AS clientName, u.email AS clientEmail,
       COALESCE(c.name, u.clientCompanyName) AS clientCompanyName, u.id AS clientDbId,
       COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) AS clientProfilePicture
     FROM jobs j
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE j.id = ${jobId}
     LIMIT 1`
  );
  const arr = rows[0] as unknown as any[];
  return arr[0] ?? null;
}

/**
 * Admin: get all applicants (interested_artists) for a job with full artist info.
 */
export async function getAdminJobApplicants(jobId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT ia.id, ia.status, ia.createdAt, ia.bubbleCreatedAt, ia.converted,
       ia.artistHourlyRate, ia.clientHourlyRate, ia.artistFlatRate, ia.clientFlatRate,
       ia.totalHours, ia.isHourlyRate, ia.message, ia.resumeLink,
       u.id AS artistId, u.firstName AS artistFirstName, u.lastName AS artistLastName,
       u.name AS artistName, u.email AS artistEmail, u.profilePicture AS artistProfilePicture,
       u.location AS artistLocation, u.artswrkPro, u.artswrkBasic, u.slug AS artistSlug,
       u.artistDisciplines
     FROM interested_artists ia
     LEFT JOIN users u ON ia.artistUserId = u.id
     WHERE ia.jobId = ${jobId}
     ORDER BY COALESCE(ia.bubbleCreatedAt, ia.createdAt) DESC`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: get all bookings for a job with artist info.
 */
export async function getAdminJobBookings(jobId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT b.id, b.bookingStatus, b.paymentStatus, b.clientRate, b.artistRate,
       b.totalClientRate, b.totalArtistRate, b.grossProfit, b.hours,
       b.manualArtistTotal, b.manualClientTotal, b.manualTotalsReason, b.manualTotalsSetAt,
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy, b.proposedRateAt, b.proposedRateReason,
       b.startDate, b.endDate, b.locationAddress, b.externalPayment,
       u.firstName AS artistFirstName, u.lastName AS artistLastName,
       u.name AS artistName, u.profilePicture AS artistProfilePicture, u.id AS artistId
     FROM bookings b
     LEFT JOIN users u ON b.artistUserId = u.id
     WHERE b.jobId = ${jobId} AND (b.deleted IS NULL OR b.deleted = 0)
     ORDER BY COALESCE(b.startDate, b.bubbleCreatedAt, b.createdAt) DESC`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: update a regular job's editable fields.
 */
const JOB_DATE_COLUMNS = ["startDate", "endDate", "boostStartDate", "boostEndDate"] as const;

export async function updateAdminJob(jobId: number, fields: Record<string, any>) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const { eq } = await import("drizzle-orm");
  const { jobs: jobsTable } = await import("../drizzle/schema");
  // Belt and braces on the date columns: Drizzle calls .toISOString() on
  // whatever it's handed, so a stray "YYYY-MM-DD" string throws and takes the
  // entire update with it. Callers should pass Dates; this makes a slip a
  // no-op rather than a failed save.
  const safe: Record<string, any> = { ...fields };
  for (const col of JOB_DATE_COLUMNS) {
    const v = safe[col];
    if (typeof v === "string") {
      const d = new Date(v);
      safe[col] = isNaN(d.getTime()) ? null : d;
    }
  }
  await db.update(jobsTable).set(safe).where(eq(jobsTable.id, jobId));
}

/**
 * Admin: update a PRO (premium) job's editable fields.
 */
export async function updateAdminProJob(jobId: number, fields: Record<string, any>) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const { eq } = await import("drizzle-orm");
  const { premiumJobs: premiumJobsTable } = await import("../drizzle/schema");
  await db.update(premiumJobsTable).set(fields).where(eq(premiumJobsTable.id, jobId));
}

/**
 * Admin: get all jobs posted by a given client.
 */
export async function getAdminClientJobs(clientUserId: number, limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT
       j.id, j.requestStatus, j.description, j.locationAddress,
       ${utcIsoSql('j.startDate')} AS startDate, j.dateType, j.isHourly, j.openRate,
       j.artistHourlyRate, j.clientHourlyRate, j.artistFlatRate, j.clientFlatRate,
       j.bubbleCreatedAt, j.createdAt,
       (SELECT COUNT(*) FROM interested_artists ia WHERE ia.jobId = j.id) AS applicantCount,
       (SELECT COUNT(*) FROM bookings b WHERE b.jobId = j.id AND (b.deleted IS NULL OR b.deleted = 0)) AS bookingCount
     FROM jobs j
     WHERE j.clientUserId = ${clientUserId}
     ORDER BY COALESCE(j.bubbleCreatedAt, j.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: get all bookings for a given client with artist info + spend.
 */
export async function getAdminClientBookings(clientUserId: number, limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT
       b.id, b.bookingStatus, b.paymentStatus, b.clientRate, b.artistRate,
       b.totalClientRate, b.totalArtistRate, b.grossProfit, b.hours,
       b.manualArtistTotal, b.manualClientTotal, b.manualTotalsReason, b.manualTotalsSetAt,
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy, b.proposedRateAt, b.proposedRateReason,
       b.startDate, b.endDate, b.locationAddress, b.description,
       b.externalPayment, b.bubbleCreatedAt, b.createdAt,
       u.firstName AS artistFirstName, u.lastName AS artistLastName, u.name AS artistName,
       u.profilePicture AS artistProfilePicture,
       u.id AS artistUserId
     FROM bookings b
     LEFT JOIN users u ON b.artistUserId = u.id
     WHERE b.clientUserId = ${clientUserId} AND (b.deleted IS NULL OR b.deleted = 0)
     ORDER BY COALESCE(b.startDate, b.bubbleCreatedAt, b.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: get all applications (interested_artists) for a given artist, with job + client info.
 */
export async function getAdminArtistApplications(artistUserId: number, limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT
       ia.id, ia.status, ia.createdAt, ia.bubbleCreatedAt, ia.converted,
       ia.artistHourlyRate, ia.clientHourlyRate, ia.artistFlatRate, ia.clientFlatRate,
       ia.totalHours, ia.isHourlyRate, ia.message,
       ia.jobId,
       j.description, j.locationAddress, ${utcIsoSql('j.startDate')} AS startDate, j.requestStatus, j.dateType,
       j.isHourly, j.openRate, j.artistHourlyRate AS jobArtistRate, j.clientHourlyRate AS jobClientRate,
       u.hiringCategory,
       COALESCE(c.name, u.clientCompanyName) AS clientCompanyName, u.id AS clientUserId,
       COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) AS clientProfilePicture
     FROM interested_artists ia
     JOIN jobs j ON ia.jobId = j.id
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE ia.artistUserId = ${artistUserId}
     ORDER BY COALESCE(ia.bubbleCreatedAt, ia.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Admin: get all bookings for a given artist with client info + per-booking payment totals.
 */
export async function getAdminArtistBookings(artistUserId: number, limit = 100, offset = 0) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT
       b.id, b.bookingStatus, b.paymentStatus, b.clientRate, b.artistRate,
       b.totalClientRate, b.totalArtistRate, b.grossProfit, b.hours,
       b.manualArtistTotal, b.manualClientTotal, b.manualTotalsReason, b.manualTotalsSetAt,
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy, b.proposedRateAt, b.proposedRateReason,
       b.startDate, b.endDate, b.locationAddress, b.description,
       b.externalPayment, b.bubbleCreatedAt, b.createdAt,
       u.clientCompanyName, u.id AS clientUserId,
       COALESCE(u.enterpriseLogoUrl, u.profilePicture) AS clientProfilePicture,
       (SELECT SUM(p.stripeAmount) FROM payments p WHERE p.bookingId = b.id AND p.stripeStatus = 'succeeded') AS totalPaidCents
     FROM bookings b
     LEFT JOIN users u ON b.clientUserId = u.id
     WHERE b.artistUserId = ${artistUserId} AND (b.deleted IS NULL OR b.deleted = 0)
     ORDER BY COALESCE(b.startDate, b.bubbleCreatedAt, b.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

export async function setUserPassword(
  userId: number,
  passwordHash: string,
  isTemporary: boolean
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(users)
    .set({ passwordHash, passwordIsTemporary: isTemporary, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

// ── Interested Artists queries ────────────────────────────────────────────────

// Alias for the artist user join
const artistUser = users;

/**
 * Get all interested artist records for a client, optionally filtered by job.
 * JOINs on users table to include real artist name + photo.
 */
export async function getInterestedArtistsByClientId(
  clientUserId: number,
  limit = 100,
  offset = 0,
  statusFilter?: string[],
  jobId?: number
) {
  const db = await getDb();
  if (!db) return [];

  const conditions = [eq(interestedArtists.clientUserId, clientUserId)];
  if (statusFilter && statusFilter.length > 0) {
    const statusConds = statusFilter.map(s => eq(interestedArtists.status, s));
    conditions.push(or(...statusConds)!);
  }
  if (jobId !== undefined) {
    conditions.push(eq(interestedArtists.jobId, jobId));
  }

  const rows = await db
    .select({
      // All interested_artists columns
      id: interestedArtists.id,
      bubbleId: interestedArtists.bubbleId,
      jobId: interestedArtists.jobId,
      bubbleRequestId: interestedArtists.bubbleRequestId,
      artistUserId: interestedArtists.artistUserId,
      bubbleArtistId: interestedArtists.bubbleArtistId,
      clientUserId: interestedArtists.clientUserId,
      bubbleClientId: interestedArtists.bubbleClientId,
      bubbleServiceId: interestedArtists.bubbleServiceId,
      bubbleBookingId: interestedArtists.bubbleBookingId,
      status: interestedArtists.status,
      converted: interestedArtists.converted,
      isHourlyRate: interestedArtists.isHourlyRate,
      artistHourlyRate: interestedArtists.artistHourlyRate,
      clientHourlyRate: interestedArtists.clientHourlyRate,
      artistFlatRate: interestedArtists.artistFlatRate,
      clientFlatRate: interestedArtists.clientFlatRate,
      totalHours: interestedArtists.totalHours,
      startDate: interestedArtists.startDate,
      endDate: interestedArtists.endDate,
      resumeLink: interestedArtists.resumeLink,
      message: interestedArtists.message,
      createdAt: interestedArtists.createdAt,
      updatedAt: interestedArtists.updatedAt,
      bubbleCreatedAt: interestedArtists.bubbleCreatedAt,
      bubbleModifiedAt: interestedArtists.bubbleModifiedAt,
      // Artist user fields
      artistFirstName: artistUser.firstName,
      artistLastName: artistUser.lastName,
      artistName: artistUser.name,
      artistProfilePicture: artistUser.profilePicture,
      artistSlug: artistUser.slug,
      artistAvailability: artistUser.optionAvailability,
      artistBio: artistUser.bio,
      artistLocation: artistUser.location,
    })
    .from(interestedArtists)
    .leftJoin(artistUser, eq(interestedArtists.artistUserId, artistUser.id))
    .where(and(...conditions))
    .orderBy(desc(interestedArtists.bubbleCreatedAt))
    .limit(limit)
    .offset(offset);

  return rows;
}

/**
 * Get applicant stats for a client (counts by status).
 */
export async function getApplicantStatsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return { total: 0, interested: 0, confirmed: 0, declined: 0 };

  const result = await db
    .select({
      status: interestedArtists.status,
      count: sql<number>`COUNT(*)`
    })
    .from(interestedArtists)
    .where(eq(interestedArtists.clientUserId, clientUserId))
    .groupBy(interestedArtists.status);

  const stats = { total: 0, interested: 0, confirmed: 0, declined: 0 };
  for (const row of result) {
    const count = Number(row.count);
    stats.total += count;
    if (row.status === 'Interested') stats.interested += count;
    if (row.status === 'Confirmed') stats.confirmed += count;
    if (row.status === 'Declined') stats.declined += count;
  }
  return stats;
}

/**
 * Get applicants for a specific job.
 */
export async function getApplicantsByJobId(jobId: number, limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select()
    .from(interestedArtists)
    .where(eq(interestedArtists.jobId, jobId))
    .orderBy(desc(interestedArtists.bubbleCreatedAt))
    .limit(limit)
    .offset(offset);
}

// ── Booking queries ───────────────────────────────────────────────────────────

/**
 * Get all bookings for a client, optionally filtered by status.
 * JOINs on users table to include real artist name + photo.
 */
export async function getBookingsByClientId(
  clientUserId: number,
  limit = 100,
  offset = 0,
  statusFilter?: string[]
) {
  const db = await getDb();
  if (!db) return [];

  // Bookings deleted in Bubble stay in the table (1,647 of them) but must never
  // reach a client or artist — they surfaced as phantom "Pay Now" duplicates.
  const conditions = [eq(bookings.clientUserId, clientUserId), eq(bookings.deleted, false)];
  if (statusFilter && statusFilter.length > 0) {
    const statusConds = statusFilter.map(s => eq(bookings.bookingStatus, s));
    conditions.push(or(...statusConds)!);
  }

  return db
    .select({
      // All bookings columns
      id: bookings.id,
      bubbleId: bookings.bubbleId,
      jobId: bookings.jobId,
      bubbleRequestId: bookings.bubbleRequestId,
      interestedArtistId: bookings.interestedArtistId,
      bubbleInterestedArtistId: bookings.bubbleInterestedArtistId,
      clientUserId: bookings.clientUserId,
      bubbleClientId: bookings.bubbleClientId,
      artistUserId: bookings.artistUserId,
      bubbleArtistId: bookings.bubbleArtistId,
      bookingStatus: bookings.bookingStatus,
      paymentStatus: bookings.paymentStatus,
      clientRate: bookings.clientRate,
      totalClientRate: bookings.totalClientRate,
      // The card shows what the studio actually pays and the rate it is
      // built from. Without these it printed clientRate, which on an
      // hourly booking is the PER-HOUR figure -- a 2-hour class at $50/hr
      // read as "$50" when $105 was owed.
      rateType: bookings.rateType,
      hourlyRate: bookings.hourlyRate,
      flatRate: bookings.flatRate,
      // artistRate, totalArtistRate, grossProfit, stripeFee and postFeeRevenue
      // are deliberately NOT selected: this is the client's own booking list,
      // and those columns are Artswrk's margin. They were being sent to the
      // browser and rendered as an "Artist: $X" line on every booking card.
      hours: bookings.hours,
      externalPayment: bookings.externalPayment,
      startDate: bookings.startDate,
      endDate: bookings.endDate,
      locationAddress: bookings.locationAddress,
      locationLat: bookings.locationLat,
      locationLng: bookings.locationLng,
      description: bookings.description,
      stripeCheckoutUrl: bookings.stripeCheckoutUrl,
      paymentMethod: bookings.paymentMethod,
      directPayConfirmedAt: bookings.directPayConfirmedAt,
      artswrkInvoiceSubmittedAt: bookings.artswrkInvoiceSubmittedAt,
      invoicePaymentToken: bookings.invoicePaymentToken,
      invoiceStripeCheckoutUrl: bookings.invoiceStripeCheckoutUrl,
      invoiceTotalCents: bookings.invoiceTotalCents,
      isAdminBooking: bookings.isAdminBooking,
      isRecurring: bookings.isRecurring,
      recurringSeriesId: bookings.recurringSeriesId,
      addedToSpreadsheet: bookings.addedToSpreadsheet,
      deleted: bookings.deleted,
      createdAt: bookings.createdAt,
      updatedAt: bookings.updatedAt,
      bubbleCreatedAt: bookings.bubbleCreatedAt,
      bubbleModifiedAt: bookings.bubbleModifiedAt,
      // Artist user fields
      artistFirstName: artistUser.firstName,
      artistLastName: artistUser.lastName,
      artistName: artistUser.name,
      artistProfilePicture: artistUser.profilePicture,
      artistSlug: artistUser.slug,
      artistAvailability: artistUser.optionAvailability,
      artistBio: artistUser.bio,
      artistLocation: artistUser.location,
    })
    .from(bookings)
    .leftJoin(artistUser, eq(bookings.artistUserId, artistUser.id))
    .where(and(...conditions))
    .orderBy(desc(sql`COALESCE(${bookings.bubbleCreatedAt}, ${bookings.createdAt})`))
    .limit(limit)
    .offset(offset);
}

/**
 * Get booking stats for a client (counts by status + financial totals).
 */
export async function getBookingStatsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return { total: 0, confirmed: 0, completed: 0, cancelled: 0, paid: 0, unpaid: 0, awaitingPayment: 0, weeksAwaitingPayment: 0, weeksAwaitingCents: 0, totalRevenue: 0, artistsHired: 0 };

  const statusResult = await db
    .select({
      bookingStatus: bookings.bookingStatus,
      paymentStatus: bookings.paymentStatus,
      count: sql<number>`COUNT(*)`,
      sumClientRate: sql<number>`SUM(COALESCE(totalClientRate, clientRate, 0))`,
    })
    .from(bookings)
    .where(and(eq(bookings.clientUserId, clientUserId), eq(bookings.deleted, false)))
    .groupBy(bookings.bookingStatus, bookings.paymentStatus);

  const stats = { total: 0, confirmed: 0, completed: 0, cancelled: 0, paid: 0, unpaid: 0, awaitingPayment: 0, weeksAwaitingPayment: 0, weeksAwaitingCents: 0, totalRevenue: 0, artistsHired: 0 };
  for (const row of statusResult) {
    const count = Number(row.count);
    stats.total += count;
    if (row.bookingStatus === 'Confirmed') stats.confirmed += count;
    if (row.bookingStatus === 'Completed') stats.completed += count;
    if (row.bookingStatus === 'Cancelled') stats.cancelled += count;
    if (row.paymentStatus === 'Paid') {
      stats.paid += count;
      stats.totalRevenue += Number(row.sumClientRate ?? 0);
    }
    if (row.paymentStatus === 'Unpaid') stats.unpaid += count;
    // Matches the old Bubble rule exactly: the "Pay Artists" prompt fired
    // off bookingStatus = 'Pay Now', which is set the instant the artist
    // invoices (markArtswrkInvoiceSubmitted) and cleared back to 'Confirmed'
    // once paid (markInvoicePaid) — a `direct`-pay booking never passes
    // through 'Pay Now' at all, so this naturally excludes those too.
    if (row.bookingStatus === 'Pay Now') stats.awaitingPayment += count;
  }

  // Weekly class bookings never reach 'Pay Now': they run all season, and it is
  // each WEEK that gets invoiced. Counting only the booking status meant a studio
  // whose teacher had submitted four weeks of hours saw no task at all, and no
  // prompt that money was owed.
  const [weeks] = (await db.execute(`
    SELECT COUNT(*) AS n, COALESCE(SUM(bp.invoiceTotalCents), 0) AS cents
    FROM booking_periods bp
    JOIN bookings b ON b.id = bp.bookingId
    WHERE b.clientUserId = ${clientUserId}
      AND (b.deleted IS NULL OR b.deleted = 0)
      AND bp.status = 'artist_submitted'
  `))[0] as unknown as Array<{ n: number; cents: number }>;
  stats.weeksAwaitingPayment = Number(weeks?.n ?? 0);
  stats.weeksAwaitingCents = Number(weeks?.cents ?? 0);


  // How many different artists this studio has worked with — a studio's
  // headline number is who they have hired, not "revenue", which is the
  // opposite of what the money did from their side.
  const [hiredRows] = await db.execute(
    `SELECT COUNT(DISTINCT artistUserId) AS n FROM bookings
      WHERE clientUserId = ${clientUserId} AND deleted = 0
        AND artistUserId IS NOT NULL
        AND bookingStatus IN ('Completed', 'Confirmed', 'Pay Now')`
  );
  stats.artistsHired = Number((hiredRows as unknown as Array<{ n: number }>)[0]?.n ?? 0);

  return stats;
}

/**
 * Get bookings for a specific job.
 */
export async function getBookingsByJobId(jobId: number, limit = 50, offset = 0) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select()
    .from(bookings)
    .where(eq(bookings.jobId, jobId))
    .orderBy(desc(bookings.startDate))
    .limit(limit)
    .offset(offset);
}

/**
 * Get a single booking by its local ID.
 */
export async function getBookingById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(bookings).where(eq(bookings.id, id)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

/**
 * Full booking detail for the client-facing booking detail page — the
 * booking itself, the artist's profile summary, and the job it came from.
 * Scoped to clientUserId so a client can only ever see their own bookings.
 */
export async function getClientBookingDetail(bookingId: number, clientUserId: number) {
  const db = await getDb();
  if (!db) return null;
  // Explicit column list, NOT b.* — Artswrk's margin must never reach a client.
  // artistRate, totalArtistRate, grossProfit, stripeFee and postFeeRevenue are
  // deliberately absent: `b.*` shipped all of them in the response payload, so
  // hiding them in the UI alone still left the margin readable in devtools.
  // reimbursementsTotal is summed here so the client can see their own
  // subtotal + reimbursements = total breakdown without any artist-side figure.
  const rows = await db.execute(
    `SELECT
       b.id, b.jobId, b.interestedArtistId, b.clientUserId, b.artistUserId,
       b.bookingStatus, b.paymentStatus,
       b.clientRate, b.totalClientRate,
       b.rateType, b.hourlyRate, b.flatRate, b.paymentMethod, b.invoicePaidAt,
       -- Needed so the studio can see and answer an open rate proposal.
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy,
       b.proposedRateAt, b.proposedRateReason,
       b.hours, b.externalPayment, b.startDate, b.endDate,
       b.locationAddress, b.locationCity, b.locationState,
       -- stripeCheckoutUrl deliberately excluded: it holds a legacy Bubble
       -- Payment Link that charges for a DIFFERENT booking. Only
       -- invoiceStripeCheckoutUrl (generated here, for this booking) is safe.
       b.description,
       b.paymentMethod, b.directPayConfirmedAt,
       b.artswrkInvoiceSubmittedAt, b.invoicePaymentToken,
       b.invoiceStripeCheckoutUrl, b.invoiceTotalCents, b.invoicePaidAt,
       b.isAdminBooking, b.isRecurring, b.recurringCadence,
       b.createdAt, b.updatedAt,
       COALESCE((SELECT SUM(r.value) FROM reimbursements r WHERE r.bookingId = b.id), 0) AS reimbursementsTotal,
       -- Internal-only, stripped below before returning. Needed to work out the
       -- unit rate line and, on new bookings, the processing fee.
       b.artistRate AS _artistRate,
       b.bubbleId AS _bubbleId,
       b.recurringSeriesId AS _recurringSeriesId,
       b.hourlyRate AS _hourlyRate,
       ia.isHourlyRate AS _isHourlyRate,
       ia.clientHourlyRate AS _clientHourlyRate,
       ia.clientFlatRate AS _clientFlatRate,
       ia.totalHours AS _iaHours,
       a.firstName AS artistFirstName, a.lastName AS artistLastName, a.name AS artistName,
       a.profilePicture AS artistProfilePicture, a.slug AS artistSlug, a.location AS artistLocation,
       a.ratingScore AS artistRatingScore, a.bookingCount AS artistBookingCount,
       j.title AS jobTitle, j.description AS jobDescription, j.slug AS jobSlug
     FROM bookings b
     LEFT JOIN users a ON b.artistUserId = a.id
     LEFT JOIN jobs j ON b.jobId = j.id
     LEFT JOIN interested_artists ia ON ia.id = b.interestedArtistId
     WHERE b.id = ${bookingId} AND b.clientUserId = ${clientUserId} AND b.deleted = false
     LIMIT 1`
  );
  const arr = rows[0] as unknown as any[];
  const row = arr[0] ?? null;
  if (!row) return null;

  const {
    _artistRate, _bubbleId, _recurringSeriesId, _hourlyRate,
    _isHourlyRate, _clientHourlyRate, _clientFlatRate, _iaHours,
    ...safe
  } = row;

  // A weekly class's dates, so the detail page can show the one the studio
  // clicked rather than the season it belongs to.
  const periods = await db
    .select()
    .from(bookingPeriods)
    .where(eq(bookingPeriods.bookingId, bookingId))
    .orderBy(asc(bookingPeriods.periodNumber));

  return { ...safe, periods, pricing: buildClientPricing(row) };
}

/**
 * The money breakdown a CLIENT is shown for a booking, computed here so the
 * artist-side figures never leave the server.
 *
 * Two shapes, because the commercial model changed at cutover:
 *
 *  - Legacy (Bubble) bookings carried Artswrk's margin inside the client rate
 *    and had no separate fee. The client was billed clientRate, full stop — so
 *    that IS the subtotal and there is no fee line. Critically the artist rate
 *    must NOT be shown here: the gap between the two is the old margin.
 *  - New bookings are commission-free. The agreed rate is the subtotal and the
 *    5% sits on top as an explicit processing fee (clientRate = rate × 1.05 at
 *    confirm time). Showing the subtotal is not a margin leak — it's the same
 *    number the artist receives, which is the point of being commission-free.
 *
 * Rates on `bookings` are booking TOTALS, so the per-unit figure for the
 * "$50 × 2 hrs" line comes from the interested_artists record.
 */
export function buildClientPricing(row: any): {
  isHourly: boolean;
  unitRate: number | null;
  hours: number | null;
  subtotal: number;
  processingFee: number;
  reimbursements: number;
  total: number;
  hasProcessingFee: boolean;
} {
  const isLegacy = !!row._bubbleId;
  const reimbursements = Number(row.reimbursementsTotal ?? 0);
  const clientRate = Number(row.clientRate ?? 0);
  const artistRate = Number(row._artistRate ?? 0);

  if (row._recurringSeriesId) {
    const hours = row.hours != null ? Number(row.hours) : null;
    const unitRate = Number(row._hourlyRate ?? 0);
    const subtotal = unitRate * (hours ?? 0);
    const processingFee = processingFeeFor(subtotal + reimbursements);
    return {
      isHourly: true, unitRate, hours, subtotal, processingFee, reimbursements,
      total: row.invoiceTotalCents != null ? Number(row.invoiceTotalCents) / 100 : subtotal + reimbursements + processingFee,
      hasProcessingFee: true,
    };
  }

  // Legacy: what they were billed is the subtotal, no fee was ever charged.
  // New: the agreed rate is the subtotal and the difference is the 5% fee.
  const subtotal = isLegacy ? clientRate : (artistRate || clientRate);
  const processingFee = isLegacy ? 0 : Math.max(clientRate - subtotal, 0);

  const isHourly = row._isHourlyRate === 1 || row._isHourlyRate === true;
  const hours = row.hours != null ? Number(row.hours) : (row._iaHours != null ? Number(row._iaHours) : null);
  // Prefer the stored per-unit rate; fall back to deriving it from the total so
  // the line still renders for rows whose applicant record didn't carry one.
  const storedUnit = isHourly ? row._clientHourlyRate : row._clientFlatRate;
  const unitRate = storedUnit != null
    ? Number(storedUnit)
    : (isHourly && hours ? Number((subtotal / hours).toFixed(2)) : subtotal || null);

  return {
    isHourly,
    unitRate,
    hours,
    subtotal,
    processingFee,
    reimbursements,
    total: subtotal + processingFee + reimbursements,
    hasProcessingFee: !isLegacy,
  };
}

/**
 * Get booking linked to an interested artist record.
 */
export async function getBookingByInterestedArtistId(interestedArtistId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(bookings)
    .where(eq(bookings.interestedArtistId, interestedArtistId))
    .limit(1);
  return result.length > 0 ? result[0] : undefined;
}

// ── Payment queries ───────────────────────────────────────────────────────────

/**
 * Get all payments for a client, joined with booking info.
 */
/**
 * Bubble wrote a NEW payments row every time the same Stripe checkout session
 * reported in, so one real charge is stored as many rows — 18,168 rows for
 * 5,092 actual Stripe transactions. Left unfiltered this showed a studio seven
 * $500 charges for a single $500 payment, and overstated total revenue by
 * ~$865k.
 *
 * Every read of `payments` narrows to one row per Stripe transaction (the
 * earliest), rather than deleting anything: the duplicates are the migrated
 * record of what Bubble did, and a read-time filter is reversible.
 *
 * Rows with no stripeId fall back to their own id, so each stands alone.
 */
const DEDUPED_PAYMENT_IDS = sql`
  (SELECT MIN(p2.id) FROM payments p2 GROUP BY COALESCE(p2.stripeId, CAST(p2.id AS CHAR)))`;

export async function getPaymentsByClientId(
  clientUserId: number,
  limit = 100,
  offset = 0
) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select({
      id: payments.id,
      bubbleId: payments.bubbleId,
      bookingId: payments.bookingId,
      bubbleBookingId: payments.bubbleBookingId,
      clientUserId: payments.clientUserId,
      stripeId: payments.stripeId,
      stripeStatus: payments.stripeStatus,
      status: payments.status,
      stripeAmount: payments.stripeAmount,
      stripeApplicationFee: payments.stripeApplicationFee,
      stripeApplicationFeeAmount: payments.stripeApplicationFeeAmount,
      stripeCardBrand: payments.stripeCardBrand,
      stripeCardLast4: payments.stripeCardLast4,
      stripeCardName: payments.stripeCardName,
      stripeDescription: payments.stripeDescription,
      stripeReceiptUrl: payments.stripeReceiptUrl,
      stripeRefundUrl: payments.stripeRefundUrl,
      paymentDate: payments.paymentDate,
      createdAt: payments.createdAt,
      bubbleCreatedAt: payments.bubbleCreatedAt,
      // Booking fields for context
      bookingStartDate: bookings.startDate,
      bookingStatus: bookings.bookingStatus,
      bookingDescription: bookings.description,
      // Artist fields — null for payments with no linked booking (a
      // subscription or a job unlock, not a payment to a person).
      artistFirstName: artistUser.firstName,
      artistLastName: artistUser.lastName,
      artistName: artistUser.name,
      artistProfilePicture: artistUser.profilePicture,
    })
    .from(payments)
    .leftJoin(bookings, eq(payments.bookingId, bookings.id))
    .leftJoin(artistUser, eq(bookings.artistUserId, artistUser.id))
    .where(and(
      eq(payments.clientUserId, clientUserId),
      // Only money that actually moved. Bubble left behind $0
      // "no_payment_required" checkout sessions with a null amount, and the
      // wallet rendered each one as a transaction reading "—", so the list was
      // padded with rows that never charged anyone anything.
      inArray(payments.stripeStatus, ["paid", "succeeded"]),
      isNotNull(payments.stripeAmount),
      // One row per real Stripe transaction — see DEDUPED_PAYMENT_IDS.
      sql`${payments.id} IN ${DEDUPED_PAYMENT_IDS}`,
    ))
    .orderBy(desc(payments.paymentDate))
    .limit(limit)
    .offset(offset);
}

/**
 * Get payment stats for a client.
 */
export async function getPaymentStatsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return { total: 0, succeeded: 0, totalAmount: 0, totalFees: 0 };

  const result = await db
    .select({
      stripeStatus: payments.stripeStatus,
      count: sql<number>`COUNT(*)`,
      sumAmount: sql<number>`SUM(COALESCE(stripeAmount, 0))`,
      sumFees: sql<number>`SUM(COALESCE(stripeApplicationFeeAmount, 0))`,
    })
    .from(payments)
    .where(and(
      eq(payments.clientUserId, clientUserId),
      sql`${payments.id} IN ${DEDUPED_PAYMENT_IDS}`,
    ))
    .groupBy(payments.stripeStatus);

  const stats = { total: 0, succeeded: 0, totalAmount: 0, totalFees: 0 };
  for (const row of result) {
    const count = Number(row.count);
    stats.total += count;
    if (row.stripeStatus === 'succeeded') {
      stats.succeeded += count;
      stats.totalAmount += Number(row.sumAmount ?? 0);
      stats.totalFees += Number(row.sumFees ?? 0);
    }
  }
  return stats;
}

// ── Conversation + Message queries ────────────────────────────────────────────

/** Who sent the latest message in each conversation. One scan for the whole
 *  batch: messages.conversationId has no index, so a subquery per row is slow. */
async function lastSenders(conversationIds: number[]): Promise<Map<number, number | null>> {
  const last = new Map<number, number | null>();
  const db = await getDb();
  if (!db || conversationIds.length === 0) return last;
  const rows = await db
    .select({ conversationId: messages.conversationId, senderUserId: messages.senderUserId })
    .from(messages)
    .where(inArray(messages.conversationId, conversationIds))
    .orderBy(sql`COALESCE(${messages.bubbleCreatedAt}, ${messages.createdAt})`, messages.id);
  for (const r of rows) if (r.conversationId !== null) last.set(r.conversationId, r.senderUserId);
  return last;
}

/** unreadCount as this participant should see it: a conversation where they
 *  sent last is unread for the other person, not for them. */
async function withOwnUnread<T extends { id: number; unreadCount: number | null }>(rows: T[], userId: number): Promise<T[]> {
  const last = await lastSenders(rows.filter((r) => (r.unreadCount ?? 0) > 0).map((r) => r.id));
  return rows.map((r) => (last.get(r.id) === userId ? { ...r, unreadCount: 0 } : r));
}

/**
 * Get all conversations for a client, joined with artist info.
 * Ordered by last message date descending.
 */
export async function getConversationsByClientId(
  clientUserId: number,
  limit = 100,
  offset = 0
) {
  const db = await getDb();
  if (!db) return [];

  const rows = await db
    .select({
      id: conversations.id,
      bubbleId: conversations.bubbleId,
      clientUserId: conversations.clientUserId,
      bubbleClientId: conversations.bubbleClientId,
      artistUserId: conversations.artistUserId,
      bubbleArtistId: conversations.bubbleArtistId,
      lastMessageDate: conversations.lastMessageDate,
      unreadCount: conversations.unreadCount,
      createdAt: conversations.createdAt,
      bubbleCreatedAt: conversations.bubbleCreatedAt,
      // Artist fields
      artistFirstName: artistUser.firstName,
      artistLastName: artistUser.lastName,
      artistName: artistUser.name,
      artistProfilePicture: artistUser.profilePicture,
      artistSlug: artistUser.slug,
      clientCompanyName: sql<string | null>`null`,
      // Last message preview via correlated subquery
      lastMessageContent: sql<string | null>`(SELECT content FROM messages WHERE conversationId = ${conversations.id} ORDER BY COALESCE(bubbleCreatedAt, createdAt) DESC LIMIT 1)`,
    })
    .from(conversations)
    .leftJoin(artistUser, eq(conversations.artistUserId, artistUser.id))
    .where(eq(conversations.clientUserId, clientUserId))
    .orderBy(desc(conversations.lastMessageDate))
    .limit(limit)
    .offset(offset);
  return withOwnUnread(rows, clientUserId);
}

/**
 * Get all conversations for an artist, joined with client info.
 * Returns client data in artist* fields so the Messages UI works unchanged.
 * Ordered by last message date descending.
 */
export async function getConversationsByArtistId(
  artistUserId: number,
  limit = 100,
  offset = 0
) {
  const db = await getDb();
  if (!db) return [];

  const clientUser = users;

  const rows = await db
    .select({
      id: conversations.id,
      bubbleId: conversations.bubbleId,
      clientUserId: conversations.clientUserId,
      bubbleClientId: conversations.bubbleClientId,
      artistUserId: conversations.artistUserId,
      bubbleArtistId: conversations.bubbleArtistId,
      lastMessageDate: conversations.lastMessageDate,
      unreadCount: conversations.unreadCount,
      createdAt: conversations.createdAt,
      bubbleCreatedAt: conversations.bubbleCreatedAt,
      // Client info mapped to artist* keys so the shared UI components work
      artistFirstName: clientUser.firstName,
      artistLastName: clientUser.lastName,
      artistName: sql<string | null>`COALESCE(${clientUser.clientCompanyName}, ${clientUser.name})`,
      artistProfilePicture: clientUser.profilePicture,
      artistSlug: sql<string | null>`null`,
      // Extra field so the UI can show company name for clients
      clientCompanyName: clientUser.clientCompanyName,
      // Last message preview via correlated subquery
      lastMessageContent: sql<string | null>`(SELECT content FROM messages WHERE conversationId = ${conversations.id} ORDER BY COALESCE(bubbleCreatedAt, createdAt) DESC LIMIT 1)`,
    })
    .from(conversations)
    .leftJoin(clientUser, eq(conversations.clientUserId, clientUser.id))
    .where(eq(conversations.artistUserId, artistUserId))
    .orderBy(desc(conversations.lastMessageDate))
    .limit(limit)
    .offset(offset);
  return withOwnUnread(rows, artistUserId);
}

/**
 * Get all messages for a conversation, ordered chronologically.
 */
export async function getMessagesByConversationId(
  conversationId: number,
  limit = 200,
  offset = 0
) {
  const db = await getDb();
  if (!db) return [];

  // Use a separate alias for sender user
  const senderUser = users;

  return db
    .select({
      id: messages.id,
      bubbleId: messages.bubbleId,
      conversationId: messages.conversationId,
      senderUserId: messages.senderUserId,
      bubbleSentById: messages.bubbleSentById,
      content: messages.content,
      isSystem: messages.isSystem,
      createdAt: messages.createdAt,
      bubbleCreatedAt: messages.bubbleCreatedAt,
      // Sender info
      senderFirstName: senderUser.firstName,
      senderLastName: senderUser.lastName,
      senderName: senderUser.name,
      senderProfilePicture: senderUser.profilePicture,
      senderUserRole: senderUser.userRole,
    })
    .from(messages)
    .leftJoin(senderUser, eq(messages.senderUserId, senderUser.id))
    .where(eq(messages.conversationId, conversationId))
    .orderBy(sql`COALESCE(${messages.bubbleCreatedAt}, ${messages.createdAt})`)
    .limit(limit)
    .offset(offset);
}

/**
 * Get message stats for a client.
 */
export async function getMessageStatsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return { totalConversations: 0, totalMessages: 0, unreadMessages: 0 };

  const convos = await withOwnUnread(
    await db
      .select({ id: conversations.id, unreadCount: conversations.unreadCount })
      .from(conversations)
      .where(eq(conversations.clientUserId, clientUserId)),
    clientUserId,
  );

  const msgResult = await db
    .select({ totalMessages: sql<number>`COUNT(*)` })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(eq(conversations.clientUserId, clientUserId));

  return {
    totalConversations: convos.length,
    totalMessages: Number(msgResult[0]?.totalMessages ?? 0),
    unreadMessages: convos.reduce((n, c) => n + (c.unreadCount ?? 0), 0),
  };
}

/**
 * Sum unread messages across all conversations where user is the artist.
 */
export async function getMessageStatsByArtistId(artistUserId: number) {
  const db = await getDb();
  if (!db) return { totalConversations: 0, totalMessages: 0, unreadMessages: 0 };

  const convos = await withOwnUnread(
    await db
      .select({ id: conversations.id, unreadCount: conversations.unreadCount })
      .from(conversations)
      .where(eq(conversations.artistUserId, artistUserId)),
    artistUserId,
  );

  const msgResult = await db
    .select({ totalMessages: sql<number>`COUNT(*)` })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(eq(conversations.artistUserId, artistUserId));

  return {
    totalConversations: convos.length,
    totalMessages: Number(msgResult[0]?.totalMessages ?? 0),
    unreadMessages: convos.reduce((n, c) => n + (c.unreadCount ?? 0), 0),
  };
}

/**
 * Mark a conversation as read (set unreadCount = 0).
 * Only succeeds if the requesting user is a participant.
 */
export async function markConversationAsRead(conversationId: number, userId: number) {
  const db = await getDb();
  if (!db) return;

  const { or } = await import("drizzle-orm");

  // Verify user is a participant before clearing unread
  const rows = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        or(
          eq(conversations.clientUserId, userId),
          eq(conversations.artistUserId, userId)
        )
      )
    )
    .limit(1);

  if (rows.length === 0) return; // not a participant — ignore

  // Your own message sitting unread is the other person's unread, not yours:
  // opening the thread you just sent must not clear their badge.
  if ((await lastSenders([conversationId])).get(conversationId) === userId) return;

  await db
    .update(conversations)
    .set({ unreadCount: 0 })
    .where(eq(conversations.id, conversationId));
}

// ── Wallet / Payment helpers ──────────────────────────────────────────────────

/**
 * Get wallet stats for the Payments page:
 * - totalSpent: sum of clientRate for all completed/confirmed/pay-now bookings
 * - futurePayments: sum of clientRate for confirmed bookings (upcoming)
 * - pendingCount: number of "Pay Now" bookings
 * - totalPaidAmount: sum of stripeAmount (cents) for succeeded payments → divide by 100 for dollars
 */
export async function getWalletStatsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return { totalSpent: 0, futurePayments: 0, futureCount: 0, pendingCount: 0, totalPaidAmount: 0 };

  const [totalRow] = await db
    .select({ total: sql<number>`SUM(COALESCE(clientRate, 0))` })
    .from(bookings)
    .where(and(
      eq(bookings.clientUserId, clientUserId),
      eq(bookings.deleted, false),
      inArray(bookings.bookingStatus, ['Completed', 'Confirmed', 'Pay Now'])
    ));

  // Everything the studio still has to pay for, across every kind of booking.
  //
  // Summing clientRate over confirmed bookings counted a weekly class once, at
  // its hourly rate — a season of thirty-nine classes showed up as $80. An
  // hourly booking's real cost is rate x hours plus the processing fee, and a
  // weekly class owes that for every class date still to come.
  // clientRate means two things, and this is where that bit hardest.
  //
  // On a class date or a legacy weekly booking it is the PER-HOUR rate, so the
  // studio owes rate x hours plus the fee. On every other booking it is
  // already the whole total WITH the fee in it, so multiplying is wrong twice
  // over: Camia Green's $446 booking (5 hrs at $85/hr) was reported to
  // Inspirations PAC as 446 x 5 x 1.05 = $2,341.50 of future payments.
  const PERIOD_TOTAL = `ROUND(b.clientRate * b.hours * 1.05, 2)`;
  const [futureRows] = await db.execute(`
    SELECT
      COALESCE(SUM(CASE
        WHEN (b.recurringSeriesId IS NOT NULL
              OR (COALESCE(b.isAdminBooking, 0) = 1 AND COALESCE(b.isRecurring, 0) = 1))
             AND b.hours IS NOT NULL
        THEN ${PERIOD_TOTAL}
        ELSE COALESCE(b.totalClientRate, b.clientRate, 0)
      END), 0) AS total,
      COUNT(*) AS n
    FROM bookings b
    WHERE b.clientUserId = ${clientUserId}
      AND b.deleted = 0
      AND b.bookingStatus = 'Confirmed'
      -- The season row is not a booking anyone pays; its class dates are.
      AND NOT (COALESCE(b.isAdminBooking, 0) = 1 AND COALESCE(b.isRecurring, 0) = 1)
  `);

  // Class dates that still live as billing periods (weekly classes created
  // before they were stored one booking per date).
  const [futurePeriodRows] = await db.execute(`
    SELECT
      -- A legacy weekly booking DOES store a per-hour rate, so here the
      -- multiplication is correct.
      COALESCE(SUM(${PERIOD_TOTAL}), 0) AS total,
      COUNT(*) AS n
    FROM booking_periods p
    JOIN bookings b ON b.id = p.bookingId
    WHERE b.clientUserId = ${clientUserId}
      AND b.deleted = 0
      AND p.status IN ('upcoming', 'open')
      AND b.hours IS NOT NULL
  `);

  const futureBookings = (futureRows as unknown as Array<{ total: number; n: number }>)[0];
  const futurePeriods = (futurePeriodRows as unknown as Array<{ total: number; n: number }>)[0];
  const futureRow = {
    total: Number(futureBookings?.total ?? 0) + Number(futurePeriods?.total ?? 0),
    count: Number(futureBookings?.n ?? 0) + Number(futurePeriods?.n ?? 0),
  };

  const [pendingRow] = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(bookings)
    .where(and(
      eq(bookings.clientUserId, clientUserId),
      eq(bookings.deleted, false),
      eq(bookings.bookingStatus, 'Pay Now')
    ));

  // 'paid' and 'succeeded' are both settled — Stripe uses the first for
  // Checkout Sessions and the second for PaymentIntents. Counting only
  // 'succeeded' missed 17,899 of the 18,214 real payments in the table.
  const [paidRow] = await db
    .select({ total: sql<number>`SUM(COALESCE(stripeAmount, 0))` })
    .from(payments)
    .where(and(
      eq(payments.clientUserId, clientUserId),
      inArray(payments.stripeStatus, ['paid', 'succeeded'])
    ));

  return {
    totalSpent: Number(totalRow?.total ?? 0),
    futurePayments: futureRow.total,
    // Counted from the same rows as the total above, so the figure and the
    // "N bookings upcoming" under it can never disagree.
    futureCount: futureRow.count,
    pendingCount: Number(pendingRow?.count ?? 0),
    // stripeAmount is in cents — divide by 100 for dollars
    totalPaidAmount: Number(paidRow?.total ?? 0) / 100,
  };
}

/**
 * Get pending "Pay Now" bookings for the client, joined with artist info.
 */
export async function getPendingPaymentsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select({
      id: bookings.id,
      clientRate: bookings.clientRate,
      startDate: bookings.startDate,
      bookingStatus: bookings.bookingStatus,
      // stripeCheckoutUrl is deliberately NOT selected. It holds a Stripe
      // Payment Link imported from Bubble that points at whatever product
      // Bubble had configured — not at this booking, and not at this artist.
      // Sending a client there charges them for someone else's booking.
      artistFirstName: artistUser.firstName,
      artistLastName: artistUser.lastName,
      artistName: artistUser.name,
      artistProfilePicture: artistUser.profilePicture,
      artistSlug: artistUser.slug,
    })
    .from(bookings)
    .leftJoin(artistUser, eq(bookings.artistUserId, artistUser.id))
    .where(and(
      eq(bookings.clientUserId, clientUserId),
      eq(bookings.deleted, false),
      eq(bookings.bookingStatus, 'Pay Now')
    ))
    .orderBy(bookings.startDate);
}

// ── Artist Profile Queries ─────────────────────────────────────────────────────

/** Get a single artist user by their local DB id */
export async function getArtistById(artistId: number) {
  const db = await getDb();
  if (!db) return null;

  const [artist] = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
      slug: users.slug,
      profilePicture: users.profilePicture,
      bio: users.bio,
      pronouns: users.pronouns,
      artistDisciplines: users.artistDisciplines,
      artistServices: users.artistServices,
      masterArtistTypes: users.masterArtistTypes,
      masterStyles: users.masterStyles,
      artistExperiences: users.artistExperiences,
      location: users.location,
      portfolio: users.portfolio,
      website: users.website,
      instagram: users.instagram,
      tiktok: users.tiktok,
      youtube: users.youtube,
      videos: users.videos,
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      mediaPhotos: users.mediaPhotos,
      bookingCount: users.bookingCount,
      ratingScore: users.ratingScore,
      reviewCount: users.reviewCount,
      workTypes: users.workTypes,
      tagline: users.tagline,
      credits: users.credits,
    })
    .from(users)
    // A deactivated profile is gone for everyone viewing it through the site.
    .where(and(eq(users.id, artistId), isNull(users.deactivatedAt)))
    .limit(1);

  return artist ?? null;
}

/** Get a single artist user by their Bubble ID */
export async function getArtistByBubbleId(bubbleId: string) {
  const db = await getDb();
  if (!db) return null;

  const [artist] = await db
    .select()
    .from(users)
    .where(eq(users.bubbleId, bubbleId))
    .limit(1);

  return artist ?? null;
}

/** Get an artist's full history with a specific client:
 *  - jobs they applied to
 *  - bookings
 *  - conversations
 */
export async function getArtistHistoryForClient(artistUserId: number, clientUserId: number) {
  const db = await getDb();
  if (!db) return { applications: [], bookings: [], conversations: [] };

  // Applications (interested artists)
  const applications = await db
    .select({
      id: interestedArtists.id,
      status: interestedArtists.status,
      startDate: interestedArtists.startDate,
      endDate: interestedArtists.endDate,
      artistHourlyRate: interestedArtists.artistHourlyRate,
      clientHourlyRate: interestedArtists.clientHourlyRate,
      artistFlatRate: interestedArtists.artistFlatRate,
      clientFlatRate: interestedArtists.clientFlatRate,
      message: interestedArtists.message,
      resumeLink: interestedArtists.resumeLink,
      bubbleCreatedAt: interestedArtists.bubbleCreatedAt,
      jobId: interestedArtists.jobId,
      jobDescription: jobs.description,
      jobLocationAddress: jobs.locationAddress,
      jobStartDate: jobs.startDate,
    })
    .from(interestedArtists)
    .leftJoin(jobs, eq(interestedArtists.jobId, jobs.id))
    .where(and(
      eq(interestedArtists.artistUserId, artistUserId),
      eq(interestedArtists.clientUserId, clientUserId),
    ))
    .orderBy(desc(interestedArtists.bubbleCreatedAt));

  // Bookings
  const artistBookings = await db
    .select({
      id: bookings.id,
      bookingStatus: bookings.bookingStatus,
      clientRate: bookings.clientRate,
      artistRate: bookings.artistRate,
      startDate: bookings.startDate,
      endDate: bookings.endDate,
      locationAddress: bookings.locationAddress,
      stripeCheckoutUrl: bookings.stripeCheckoutUrl,
      bubbleCreatedAt: bookings.bubbleCreatedAt,
    })
    .from(bookings)
    .where(and(
      eq(bookings.artistUserId, artistUserId),
      eq(bookings.clientUserId, clientUserId),
      eq(bookings.deleted, false),
    ))
    .orderBy(desc(bookings.bubbleCreatedAt));

  // Conversations
  const artistConversations = await db
    .select({
      id: conversations.id,
      lastMessageDate: conversations.lastMessageDate,
      unreadCount: conversations.unreadCount,
      bubbleCreatedAt: conversations.bubbleCreatedAt,
    })
    .from(conversations)
    .where(and(
      eq(conversations.artistUserId, artistUserId),
      eq(conversations.clientUserId, clientUserId),
    ))
    .orderBy(desc(conversations.bubbleCreatedAt));

  return {
    applications,
    bookings: artistBookings,
    conversations: artistConversations,
  };
}

// ── Job Creation ──────────────────────────────────────────────────────────────

export interface CreateJobInput {
  clientUserId?: number;
  clientCompanyId?: number;
  clientEmail?: string;
  title?: string;
  description?: string;
  locationAddress?: string;
  locationLat?: string;
  locationLng?: string;
  /** Structured Google Places data behind the address, for city/state filtering. */
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  dateType?: string;
  startDate?: Date;
  endDate?: Date;
  isHourly?: boolean;
  openRate?: boolean;
  clientHourlyRate?: number;
  artistHourlyRate?: number;
  transportation?: boolean;
  /** Job status — "Pending Payment" until Stripe confirms, then "Active" */
  requestStatus?: string;
  slug?: string;
  hours?: number;
  /** Bubble master_service_type id — what kind of work this is. Required on
   *  every posting path: it's the primary filter for job-alert emails and for
   *  the personalized jobs feed, so a job without one reaches nobody. */
  masterServiceTypeId?: string | null;
  /** Bubble master_artist_type id — the parent category of the service type
   *  above, resolved alongside it. The jobs feed filters on this too. */
  bubbleArtistTypeId?: string | null;
}

/**
 * Insert a new job row and return the created record.
 */
export async function createJob(input: CreateJobInput) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [result] = await db
    .insert(jobs)
    .values({
      clientUserId: input.clientUserId,
      clientCompanyId: input.clientCompanyId,
      clientEmail: input.clientEmail,
      title: input.title,
      description: input.description,
      locationAddress: input.locationAddress,
      locationLat: input.locationLat,
      locationLng: input.locationLng,
      locationCity: input.locationCity,
      locationState: input.locationState,
      locationPlaceId: input.locationPlaceId,
      dateType: input.dateType ?? "Single Date",
      startDate: input.startDate,
      endDate: input.endDate,
      isHourly: input.isHourly ?? true,
      openRate: input.openRate ?? false,
      clientHourlyRate: input.clientHourlyRate,
      artistHourlyRate: input.artistHourlyRate,
      transportation: input.transportation ?? false,
      requestStatus: input.requestStatus ?? "Pending Payment",
      slug: input.slug,
      hours: input.hours,
      masterServiceTypeId: input.masterServiceTypeId,
      bubbleArtistTypeId: input.bubbleArtistTypeId,
      // Enter the job-alert queue only once the job is actually live. A job
      // sitting in "Pending Payment" must not be emailed to the network, so it
      // stays NULL until activateJob flips it. NULL is treated as suppressed
      // everywhere, never as pending — the safe direction to fail in.
      networkStatus: (input.requestStatus ?? "Pending Payment") === "Active" ? "pending" : null,
    });
  const newId = (result as { insertId: number }).insertId;

  // The slug can only be built once the id exists, because the public URL is
  // resolved by the id on the END of it. Neither caller ever passed one, so
  // every job posted on the new site was created with slug NULL -- 1,830 of
  // 3,979 rows -- and anything that linked straight off `job.slug` produced a
  // dead link. Set here so a job's canonical URL is right from the start.
  if (!input.slug) {
    const slug = buildJobSlug(input.title, newId);
    await db.update(jobs).set({ slug }).where(eq(jobs.id, newId));
  }

  const [job] = await db.select().from(jobs).where(eq(jobs.id, newId));
  return job;
}

/**
 * Activate a job after successful Stripe payment.
 */
export async function activateJob(jobId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(jobs)
    // Joining the queue is part of going live — this is the paid path's
    // equivalent of what createJob does for free posts.
    .set({ requestStatus: "Active", networkStatus: "pending" })
    .where(eq(jobs.id, jobId));
}

/**
 * Save Stripe customer ID on the user record (client side).
 */
export async function saveClientStripeCustomerId(userId: number, stripeCustomerId: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(users)
    .set({ clientStripeCustomerId: stripeCustomerId })
    .where(eq(users.id, userId));
}

/**
 * Save Stripe subscription ID on the user record (client side).
 */
export async function saveClientSubscriptionId(userId: number, subscriptionId: string, priceId?: string | null) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await assertPlanTierCompatibleWithUserRole(userId, "client_premium");
  await db
    .update(users)
    .set({
      clientSubscriptionId: subscriptionId, clientPremium: true,
      planTier: "client_premium", stripeSubscriptionId: subscriptionId,
      ...(priceId ? { stripePriceId: priceId } : {}),
    })
    .where(eq(users.id, userId));
}

/**
 * Create a brand-new user account (self-signup).
 * Generates a unique openId prefixed "local_" and stores the bcrypt hash.
 */
/** Self-signup creates a Client; an artist is switched over in onboarding. */
const NEW_USER_ROLE = "Client" as const;

export async function createNewUser(input: {
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string;
  clientCompanyName?: string;
}): Promise<{ id: number; openId: string; userRole: string }> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  // Check for duplicate email
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.email, input.email)).limit(1);
  if (existing.length > 0) throw new Error("EMAIL_TAKEN");

  const { randomUUID } = await import("crypto");
  const openId = `local_${randomUUID()}`;
  const name = `${input.firstName} ${input.lastName}`.trim();

  const result = await db.insert(users).values({
    openId,
    email: input.email,
    firstName: input.firstName,
    lastName: input.lastName,
    name,
    passwordHash: input.passwordHash,
    passwordIsTemporary: false,
    userRole: NEW_USER_ROLE,
    userSignedUp: true,
    onboardingStep: 1,
    lastSignedIn: new Date(),
    ...(input.clientCompanyName ? { clientCompanyName: input.clientCompanyName } : {}),
  });
  const newId = result[0].insertId as number;
  // Returned, not just written: the signup alert read `newUser.userRole` off
  // this result and got undefined every time, so every self-signup was
  // reported to support as "unknown role" while the row itself was fine.
  return { id: newId, openId, userRole: NEW_USER_ROLE };
}

/**
 * Save onboarding data to the user record.
 */
/**
 * Admin-only: directly override a user's plan-level flags in the DB —
 * no Stripe involved. Used to test permission gating (what a Basic/PRO/
 * Premium/Enterprise user can see and do) without a real subscription.
 */
export async function setUserPlanFlags(
  userId: number,
  flags: {
    artswrkBasic?: boolean; artswrkPro?: boolean; clientPremium?: boolean; enterprise?: boolean;
    planTier?: "artist_free" | "artist_basic" | "artist_pro" | "client_on_demand" | "client_premium" | "enterprise_on_demand" | "enterprise_subscription";
  }
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (flags.planTier) await assertPlanTierCompatibleWithUserRole(userId, flags.planTier);
  await db.update(users).set(flags).where(eq(users.id, userId));
}

/**
 * Resolve human-readable master_artist_types/master_service_types names to
 * the identifier stored on users.masterArtistTypes/masterServiceType —
 * bubbleId for rows sourced from Bubble, or the local numeric id (as a
 * string) for entries added directly in this app that have no bubbleId.
 * This is what makes the stored value match Bubble's own ID-keyed format
 * instead of the free-text names workTypes/artistServices used to store.
 */
export async function resolveMasterArtistTypeIds(names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(masterArtistTypes).where(inArray(masterArtistTypes.name, names));
  return rows.map((r) => r.bubbleId ?? String(r.id));
}

export async function resolveMasterArtistTypeNames(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const db = await getDb();
  if (!db) return [];
  const numericIds = ids.map((i) => Number(i)).filter((n) => Number.isFinite(n));
  const conditions = [inArray(masterArtistTypes.bubbleId, ids)];
  if (numericIds.length) conditions.push(inArray(masterArtistTypes.id, numericIds));
  const rows = await db.select().from(masterArtistTypes).where(or(...conditions));
  return rows.map((r) => r.name);
}

export async function resolveMasterServiceTypeIds(names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(masterServiceTypes).where(inArray(masterServiceTypes.name, names));
  return rows.map((r) => r.bubbleId ?? String(r.id));
}

/**
 * Resolve one service type — by name or by Bubble id — into the pair of ids a
 * job row stores. Job posting takes a name from the picker; the Bubble webhook
 * already has an id. Accepting both keeps one resolution path.
 *
 * Returns nulls when the value matches nothing, so a caller can decide whether
 * that's a hard error (posting) or just an unmapped legacy value (sync).
 */
export async function resolveJobServiceType(
  nameOrId: string
): Promise<{ masterServiceTypeId: string | null; bubbleArtistTypeId: string | null }> {
  const empty = { masterServiceTypeId: null, bubbleArtistTypeId: null };
  const value = nameOrId?.trim();
  if (!value) return empty;
  const db = await getDb();
  if (!db) return empty;
  const [row] = await db
    .select({
      bubbleId: masterServiceTypes.bubbleId,
      id: masterServiceTypes.id,
      artistTypeId: masterServiceTypes.bubbleArtistTypeId,
    })
    .from(masterServiceTypes)
    .where(or(eq(masterServiceTypes.name, value), eq(masterServiceTypes.bubbleId, value)))
    .limit(1);
  if (!row) return empty;
  return {
    masterServiceTypeId: row.bubbleId ?? String(row.id),
    bubbleArtistTypeId: row.artistTypeId ?? null,
  };
}

export async function resolveMasterServiceTypeNames(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const db = await getDb();
  if (!db) return [];
  const numericIds = ids.map((i) => Number(i)).filter((n) => Number.isFinite(n));
  const conditions = [inArray(masterServiceTypes.bubbleId, ids)];
  if (numericIds.length) conditions.push(inArray(masterServiceTypes.id, numericIds));
  const rows = await db.select().from(masterServiceTypes).where(or(...conditions));
  return rows.map((r) => r.name);
}

export async function resolveMasterStyleTypeIds(names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(masterStyleTypes).where(inArray(masterStyleTypes.name, names));
  return rows.map((r) => r.bubbleId ?? String(r.id));
}

export async function resolveMasterStyleTypeNames(ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const db = await getDb();
  if (!db) return [];
  const numericIds = ids.map((i) => Number(i)).filter((n) => Number.isFinite(n));
  const conditions = [inArray(masterStyleTypes.bubbleId, ids)];
  if (numericIds.length) conditions.push(inArray(masterStyleTypes.id, numericIds));
  const rows = await db.select().from(masterStyleTypes).where(or(...conditions));
  return rows.map((r) => r.name);
}

export async function getAllMasterArtistTypes() {
  const db = await getDb();
  if (!db) return [];
  return db.select({ id: masterArtistTypes.id, name: masterArtistTypes.name }).from(masterArtistTypes).orderBy(masterArtistTypes.name);
}

export async function getAllMasterStyleTypes() {
  const db = await getDb();
  if (!db) return [];
  return db.select({ id: masterStyleTypes.id, name: masterStyleTypes.name }).from(masterStyleTypes).orderBy(masterStyleTypes.name);
}

export async function updateUserOnboarding(userId: number, data: {
  businessOrIndividual?: string;
  hiringCategory?: string;
  /** Client business category — Dance Studio / Dance Competition / Music
   * School / Event Company / Other. The real, Bubble-sourced field (974
   * populated rows); drives Enterprise auto-detection below. */
  businessType?: string;
  clientCompanyName?: string;
  location?: string;
  /** Structured Google Places data resolved from `location`. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationCountry?: string | null;
  locationPlaceId?: string | null;
  website?: string;
  phoneNumber?: string;
  onboardingStep?: number;
  userSignedUp?: boolean;
  userRole?: "Artist" | "Client";
  // Artist-specific
  masterArtistTypes?: string[];
  masterServiceType?: string[];
  bio?: string;
  instagram?: string;
  tiktok?: string;
  youtube?: string;
  profilePicture?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const updateData: Record<string, unknown> = {};
  if (data.businessOrIndividual !== undefined) updateData.businessOrIndividual = data.businessOrIndividual;
  if (data.hiringCategory !== undefined) updateData.hiringCategory = data.hiringCategory;
  if (data.businessType !== undefined) updateData.businessType = data.businessType;
  if (data.clientCompanyName !== undefined) updateData.clientCompanyName = data.clientCompanyName;
  if (data.location !== undefined) updateData.location = data.location;
  if (data.locationLat !== undefined) updateData.locationLat = data.locationLat;
  if (data.locationLng !== undefined) updateData.locationLng = data.locationLng;
  if (data.locationCity !== undefined) updateData.locationCity = data.locationCity;
  if (data.locationState !== undefined) updateData.locationState = data.locationState;
  if (data.locationCountry !== undefined) updateData.locationCountry = data.locationCountry;
  if (data.locationPlaceId !== undefined) updateData.locationPlaceId = data.locationPlaceId;
  if (data.website !== undefined) updateData.website = data.website;
  if (data.phoneNumber !== undefined) updateData.phoneNumber = data.phoneNumber;
  if (data.onboardingStep !== undefined) updateData.onboardingStep = data.onboardingStep;
  if (data.userSignedUp !== undefined) updateData.userSignedUp = data.userSignedUp;
  if (data.userRole !== undefined) updateData.userRole = data.userRole;

  // A hiring client gets auto-promoted to Enterprise right here at
  // onboarding based on businessType — no admin step needed. Only Dance
  // Studio and Music School stay regular Client; everything else (Dance
  // Competition, Event Company, Other, etc.) is Enterprise. Only fires for
  // Client onboarding (never overrides an Artist's role), and only on the
  // way IN (never downgrades someone manually made Enterprise for another
  // reason). businessType is the real, Bubble-sourced field for this — falls
  // back to hiringCategory for any caller not yet updated to send it.
  const NON_ENTERPRISE_CATEGORIES = new Set(["Dance Studio", "Music School"]);
  const businessCategory = data.businessType ?? data.hiringCategory;
  const isAutoEnterpriseCategory = !!businessCategory && !NON_ENTERPRISE_CATEGORIES.has(businessCategory);
  if (data.userRole === "Client" && isAutoEnterpriseCategory) {
    updateData.enterprise = true;
    updateData.planTier = "enterprise_on_demand";
  } else if (data.userRole !== undefined) {
    // First time this account's role is being established — give it the
    // correct free/on-demand baseline. Never fires again once a real
    // subscription exists, since a later onboarding save wouldn't normally
    // resend userRole for an already-onboarded account.
    updateData.planTier = data.userRole === "Artist" ? "artist_free" : "client_on_demand";
  }
  if (data.masterArtistTypes !== undefined) {
    updateData.masterArtistTypes = JSON.stringify(await resolveMasterArtistTypeIds(data.masterArtistTypes));
  }
  if (data.masterServiceType !== undefined) {
    updateData.masterServiceType = JSON.stringify(await resolveMasterServiceTypeIds(data.masterServiceType));
  }
  if (data.bio !== undefined) updateData.bio = data.bio;
  if (data.instagram !== undefined) updateData.instagram = data.instagram;
  if (data.tiktok !== undefined) updateData.tiktok = data.tiktok;
  if (data.youtube !== undefined) updateData.youtube = data.youtube;
  if (data.profilePicture !== undefined) updateData.profilePicture = data.profilePicture;
  await db.update(users).set(updateData as any).where(eq(users.id, userId));
}

/**
 * Activate a boost on a job after successful Stripe payment.
 */
export async function activateBoost(jobId: number, data: {
  dailyBudget: number;
  durationDays: number;
  stripeSessionId: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const now = new Date();
  const endDate = new Date(now.getTime() + data.durationDays * 24 * 60 * 60 * 1000);
  await db.update(jobs).set({
    isBoosted: true,
    boostDailyBudget: data.dailyBudget,
    boostDurationDays: data.durationDays,
    boostStartDate: now,
    boostEndDate: endDate,
    boostStripeSessionId: data.stripeSessionId,
  }).where(eq(jobs.id, jobId));
}

/**
 * Get a single job by ID.
 */
export async function getJobById(jobId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  return rows[0] ?? null;
}

/**
 * Browse all artists (userRole = 'Artist') with optional search and filter.
 */
export async function getAllAffiliations() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({ id: affiliations.id, display: affiliations.display, logoUrl: affiliations.logoUrl })
    .from(affiliations)
    .innerJoin(userAffiliations, eq(userAffiliations.affiliationId, affiliations.id))
    .groupBy(affiliations.id)
    .orderBy(affiliations.display);
}

export async function getArtistsList({
  limit = 50,
  offset = 0,
  search,
  artistType,
  affiliationId,
  locationQuery,
  locationLat,
  locationLng,
  radiusMiles,
}: {
  limit?: number;
  offset?: number;
  search?: string;
  artistType?: string;
  affiliationId?: number;
  /** Free-text location (city name or full formatted address). */
  locationQuery?: string;
  /** Coordinates from Google Places — enables true radius filtering. */
  locationLat?: number;
  locationLng?: number;
  radiusMiles?: number;
}) {
  const db = await getDb();
  if (!db) return { artists: [], total: 0 };

  const conditions = [
    eq(users.userRole, "Artist"),
    // Deactivated accounts are scrubbed to "Deleted user" — never list them.
    isNull(users.deactivatedAt),
    // Only show artists with at least a name or firstName populated
    or(
      and(isNotNull(users.firstName), sql`${users.firstName} != ''`),
      and(isNotNull(users.name), sql`${users.name} != ''`),
    )!,
  ];

  if (search) {
    const q = `%${search}%`;
    conditions.push(
      or(
        like(users.firstName, q),
        like(users.lastName, q),
        like(users.name, q),
        like(users.slug, q),
        like(users.location, q),
      )!
    );
  }

  // ── Location ───────────────────────────────────────────────────────────────
  // Coordinates (from a Places selection) give a real radius search. Artists
  // whose coordinates aren't captured yet — migrated Bubble rows, profiles
  // saved before Places autocomplete — would silently vanish from every
  // location search, so they still match on city text. Once the geocode
  // backfill has run, the text arm only catches genuinely un-geocodable rows.
  if (locationLat !== undefined && locationLng !== undefined) {
    const radius = radiusMiles ?? DEFAULT_RADIUS_MILES;
    const withinRadius = sql`(
      ${users.locationLat} IS NOT NULL AND ${users.locationLng} IS NOT NULL
      AND (3959 * acos(LEAST(1, cos(radians(${locationLat}))
        * cos(radians(CAST(${users.locationLat} AS DECIMAL(10,6))))
        * cos(radians(CAST(${users.locationLng} AS DECIMAL(10,6))) - radians(${locationLng}))
        + sin(radians(${locationLat}))
        * sin(radians(CAST(${users.locationLat} AS DECIMAL(10,6))))))) <= ${radius}
    )`;

    if (locationQuery) {
      const cityLike = `%${extractCity(locationQuery)}%`;
      conditions.push(
        or(
          withinRadius,
          and(
            sql`(${users.locationLat} IS NULL OR ${users.locationLng} IS NULL)`,
            or(like(users.location, cityLike), like(users.locationCity, cityLike))!
          )!
        )!
      );
    } else {
      conditions.push(withinRadius);
    }
  } else if (locationQuery) {
    const cityLike = `%${extractCity(locationQuery)}%`;
    conditions.push(
      or(like(users.location, cityLike), like(users.locationCity, cityLike))!
    );
  }

  if (artistType) {
    // masterArtistTypes/masterServiceType store Bubble-matching IDs, not
    // names — resolve the filter term to its id(s) via the lookup tables,
    // then match against the stored ID arrays. Replaces the old
    // workTypes/artistServices substring match now that those fields are
    // no longer written to.
    const [artistTypeIds, serviceTypeIds] = await Promise.all([
      resolveMasterArtistTypeIds([artistType]),
      resolveMasterServiceTypeIds([artistType]),
    ]);
    const idConditions = [
      ...artistTypeIds.map((id) => like(users.masterArtistTypes, `%${id}%`)),
      ...serviceTypeIds.map((id) => like(users.masterServiceType, `%${id}%`)),
    ];
    // An unresolved filter term (stale pill value, bad input) should match
    // nothing rather than silently falling through to unfiltered results.
    conditions.push(idConditions.length ? or(...idConditions)! : sql`1 = 0`);
  }

  if (affiliationId) {
    conditions.push(
      sql`${users.id} IN (SELECT artistUserId FROM user_affiliations WHERE affiliationId = ${affiliationId})`
    );
  }

  const where = and(...conditions);

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(users)
    .where(where);

  const rawArtists = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
      slug: users.slug,
      profilePicture: users.profilePicture,
      location: users.location,
      bio: users.bio,
      masterArtistTypes: users.masterArtistTypes,
      masterServiceType: users.masterServiceType,
      artistDisciplines: users.artistDisciplines,
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      instagram: users.instagram,
    })
    .from(users)
    .where(where)
    .orderBy(
      desc(users.artswrkPro),
      desc(users.artswrkBasic),
      sql`CASE WHEN ${users.profilePicture} IS NOT NULL AND ${users.profilePicture} != '' THEN 1 ELSE 0 END DESC`,
      desc(users.createdAt)
    )
    .limit(limit)
    .offset(offset);

  // Resolve masterArtistTypes/masterServiceType ids to display names for
  // this page of results — lookup tables fetched once, not per-row.
  const [typeRows, serviceRows] = await Promise.all([
    db.select({ id: masterArtistTypes.id, bubbleId: masterArtistTypes.bubbleId, name: masterArtistTypes.name }).from(masterArtistTypes),
    db.select({ id: masterServiceTypes.id, bubbleId: masterServiceTypes.bubbleId, name: masterServiceTypes.name }).from(masterServiceTypes),
  ]);
  const nameById = new Map<string, string>();
  for (const r of [...typeRows, ...serviceRows]) nameById.set(r.bubbleId ?? String(r.id), r.name);

  const artists = rawArtists.map((a) => {
    const ids: string[] = [];
    try { ids.push(...JSON.parse(a.masterArtistTypes ?? "[]")); } catch {}
    try { ids.push(...JSON.parse(a.masterServiceType ?? "[]")); } catch {}
    const typeNames = [...new Set(ids.map((id) => nameById.get(id)).filter((n): n is string => !!n))];
    return { ...a, typeNames };
  });

  return { artists, total: Number(countRow?.count ?? 0) };
}

/**
 * Browse studio/company profiles (client_companies) — the artist-facing
 * "Browse Companies" directory. Only companies with a real name are shown.
 */
export async function getClientCompaniesList({
  limit = 48,
  offset = 0,
  search,
  locationQuery,
  locationLat,
  locationLng,
  radiusMiles,
}: {
  limit?: number;
  offset?: number;
  search?: string;
  /** Free-text location (city name or full formatted address). */
  locationQuery?: string;
  /** Coordinates from Google Places — enables true radius filtering. */
  locationLat?: number;
  locationLng?: number;
  radiusMiles?: number;
}) {
  const db = await getDb();
  if (!db) return { companies: [], total: 0 };

  const conditions = [
    isNotNull(clientCompanies.name),
    sql`${clientCompanies.name} != ''`,
  ];

  if (search) {
    const q = `%${search}%`;
    conditions.push(
      or(
        like(clientCompanies.name, q),
        like(clientCompanies.locationAddress, q),
        like(clientCompanies.description, q),
      )!
    );
  }

  // ── Location ───────────────────────────────────────────────────────────────
  // Mirrors getArtistsList: coordinates give a true radius search, and studios
  // without coordinates yet (migrated rows, addresses saved before Places
  // capture) still match on city text so they don't vanish from every search.
  if (locationLat !== undefined && locationLng !== undefined) {
    const radius = radiusMiles ?? DEFAULT_RADIUS_MILES;
    const withinRadius = sql`(
      ${clientCompanies.locationLat} IS NOT NULL AND ${clientCompanies.locationLng} IS NOT NULL
      AND (3959 * acos(LEAST(1, cos(radians(${locationLat}))
        * cos(radians(CAST(${clientCompanies.locationLat} AS DECIMAL(10,6))))
        * cos(radians(CAST(${clientCompanies.locationLng} AS DECIMAL(10,6))) - radians(${locationLng}))
        + sin(radians(${locationLat}))
        * sin(radians(CAST(${clientCompanies.locationLat} AS DECIMAL(10,6))))))) <= ${radius}
    )`;

    if (locationQuery) {
      const cityLike = `%${extractCity(locationQuery)}%`;
      conditions.push(
        or(
          withinRadius,
          and(
            sql`(${clientCompanies.locationLat} IS NULL OR ${clientCompanies.locationLng} IS NULL)`,
            or(
              like(clientCompanies.locationAddress, cityLike),
              like(clientCompanies.locationCity, cityLike),
            )!
          )!
        )!
      );
    } else {
      conditions.push(withinRadius);
    }
  } else if (locationQuery) {
    const cityLike = `%${extractCity(locationQuery)}%`;
    conditions.push(
      or(
        like(clientCompanies.locationAddress, cityLike),
        like(clientCompanies.locationCity, cityLike),
      )!
    );
  }

  const where = and(...conditions);

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(clientCompanies)
    .where(where);

  const companies = await db
    .select({
      id: clientCompanies.id,
      name: clientCompanies.name,
      logo: clientCompanies.logo,
      website: clientCompanies.website,
      description: clientCompanies.description,
      locationAddress: clientCompanies.locationAddress,
      locationLat: clientCompanies.locationLat,
      locationLng: clientCompanies.locationLng,
      locationCity: clientCompanies.locationCity,
      locationState: clientCompanies.locationState,
      transportReimbursed: clientCompanies.transportReimbursed,
      transportDetails: clientCompanies.transportDetails,
    })
    .from(clientCompanies)
    .where(where)
    .orderBy(
      sql`CASE WHEN ${clientCompanies.logo} IS NOT NULL AND ${clientCompanies.logo} != '' THEN 1 ELSE 0 END DESC`,
      desc(clientCompanies.createdAt)
    )
    .limit(limit)
    .offset(offset);

  return { companies, total: Number(countRow?.count ?? 0) };
}

export async function getArtistAffiliations(userId: number) {
  return getMyAffiliations(userId);
}

export async function getFeaturedArtists(limit = 24) {
  const db = await getDb();
  if (!db) return [];
  const rawArtists = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
      slug: users.slug,
      profilePicture: users.profilePicture,
      location: users.location,
      masterArtistTypes: users.masterArtistTypes,
      masterServiceType: users.masterServiceType,
      mediaPhotos: users.mediaPhotos,
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      bookingCount: sql<number>`(SELECT COUNT(*) FROM bookings b WHERE b.artistUserId = ${users.id} AND b.deleted = 0)`,
    })
    .from(users)
    .where(
      and(
        eq(users.userRole, "Artist"),
        isNull(users.deactivatedAt),
        isNotNull(users.profilePicture),
        sql`${users.profilePicture} != ''`,
        isNotNull(users.firstName),
        sql`${users.firstName} != ''`,
      )
    )
    .orderBy(
      desc(users.artswrkPro),
      desc(sql`(SELECT COUNT(*) FROM bookings b WHERE b.artistUserId = ${users.id} AND b.deleted = 0)`),
      desc(users.artswrkBasic),
      desc(users.createdAt),
    )
    .limit(limit);

  const [typeRows, serviceRows] = await Promise.all([
    db.select({ id: masterArtistTypes.id, bubbleId: masterArtistTypes.bubbleId, name: masterArtistTypes.name }).from(masterArtistTypes),
    db.select({ id: masterServiceTypes.id, bubbleId: masterServiceTypes.bubbleId, name: masterServiceTypes.name }).from(masterServiceTypes),
  ]);
  const nameById = new Map<string, string>();
  for (const r of [...typeRows, ...serviceRows]) nameById.set(r.bubbleId ?? String(r.id), r.name);

  return rawArtists.map((a) => {
    const ids: string[] = [];
    try { ids.push(...JSON.parse(a.masterArtistTypes ?? "[]")); } catch {}
    try { ids.push(...JSON.parse(a.masterServiceType ?? "[]")); } catch {}
    const typeNames = [...new Set(ids.map((id) => nameById.get(id)).filter((n): n is string => !!n))];
    return { ...a, typeNames };
  });
}

export async function getAllMasterServiceTypes() {
  const db = await getDb();
  if (!db) return [];
  // bubbleId and the parent artist type ride along so callers that need to
  // *store* a service type (job posting) can resolve it without a second
  // round trip, and so pickers can group the 55 options under their 9
  // categories. Name-only callers (the admin chip picker) ignore the extras.
  return db
    .select({
      id: masterServiceTypes.id,
      name: masterServiceTypes.name,
      bubbleId: masterServiceTypes.bubbleId,
      artistTypeName: masterArtistTypes.name,
      artistTypeBubbleId: masterArtistTypes.bubbleId,
    })
    .from(masterServiceTypes)
    .leftJoin(masterArtistTypes, eq(masterServiceTypes.masterArtistTypeId, masterArtistTypes.id))
    // Order by the PARENT's listingOrder, not its name: the intended order puts
    // Dance Educator and Dance Competition Staff (and their sub-services) first,
    // which alphabetical-by-parent buried behind Acting Coach. Parentless rows
    // sort last rather than first — MySQL puts NULL ahead of everything, which
    // otherwise leads the whole list with orphaned, merged-away entries.
    // Deliberately NOT filtered by isPublic: that flag is set on 21 types that
    // 7,000+ artists still hold (Voice Teacher, Piano Teacher, Customer Service
    // among them), so it does not mean "retired" and filtering on it would drop
    // live options and those artists' saved job-alert preferences.
    .orderBy(
      sql`CASE WHEN ${masterArtistTypes.listingOrder} IS NULL THEN 1 ELSE 0 END`,
      masterArtistTypes.listingOrder,
      masterArtistTypes.name,
      masterServiceTypes.listingOrder,
      masterServiceTypes.name
    );
}

/**
 * Distinct artist type / service values actually present on real artists,
 * sorted by how many artists have each one. Reads users.masterArtistTypes +
 * users.masterServiceType (Bubble-matching IDs) and resolves them against
 * the master_artist_types/master_service_types lookup tables — fetched once
 * as small id->name maps rather than resolved per-row.
 */
export async function getArtistTypeCounts() {
  const db = await getDb();
  if (!db) return [];

  const [typeRows, serviceRows, userRows] = await Promise.all([
    db.select({ id: masterArtistTypes.id, bubbleId: masterArtistTypes.bubbleId, name: masterArtistTypes.name }).from(masterArtistTypes),
    db.select({ id: masterServiceTypes.id, bubbleId: masterServiceTypes.bubbleId, name: masterServiceTypes.name }).from(masterServiceTypes),
    db
      .select({ masterArtistTypes: users.masterArtistTypes, masterServiceType: users.masterServiceType })
      .from(users)
      .where(eq(users.userRole, "Artist")),
  ]);

  const nameById = new Map<string, string>();
  for (const r of [...typeRows, ...serviceRows]) nameById.set(r.bubbleId ?? String(r.id), r.name);

  const counts = new Map<string, number>();
  for (const row of userRows) {
    const ids: string[] = [];
    try { ids.push(...JSON.parse(row.masterArtistTypes ?? "[]")); } catch {}
    try { ids.push(...JSON.parse(row.masterServiceType ?? "[]")); } catch {}
    const names = new Set(ids.map((id) => nameById.get(id)).filter((n): n is string => !!n));
    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count);
}

// ── Admin Helpers ─────────────────────────────────────────────────────────────

/** Bubble booking financial fields are stored as dollar values; admin UI APIs use cents. */
export function bookingDollarsToCents(value: unknown): number {
  return Math.round(Number(value ?? 0) * 100);
}

/** Overview stats for the admin dashboard */
export async function getAdminOverviewStats() {
  const db = await getDb();
  if (!db) return null;

  // Headline metrics count every live record, whether it came from the Bubble
  // migration or was created here. Counting only Bubble-sourced rows (what this
  // did originally, to keep migration totals honest) silently froze the admin
  // dashboard at migration time: new signups, natively posted jobs and bookings
  // taken on this site never appeared. Rows still dedupe by Bubble ID where one
  // exists, so preserved historical duplicates don't inflate the totals; native
  // rows have no Bubble ID and count once by their own id. Artist/client splits
  // follow userRole, the same identity source the dashboards route on.
  const userKey = sql<number>`count(distinct coalesce(${users.bubbleId}, concat('local:', ${users.id})))`;
  const [totalUsers] = await db.select({ count: userKey }).from(users);
  const [totalArtists] = await db.select({ count: userKey }).from(users).where(eq(users.userRole, "Artist"));
  const [totalClients] = await db.select({ count: userKey }).from(users).where(eq(users.userRole, "Client"));
  const [proArtists] = await db.select({ count: userKey }).from(users).where(and(eq(users.userRole, "Artist"), eq(users.artswrkPro, true)));
  const [basicArtists] = await db.select({ count: userKey }).from(users).where(and(eq(users.userRole, "Artist"), eq(users.artswrkBasic, true)));
  const [priorityArtists] = await db.select({ count: userKey }).from(users).where(and(eq(users.userRole, "Artist"), eq(users.priorityList, true)));
  const [premiumClients] = await db.select({ count: userKey }).from(users).where(and(eq(users.userRole, "Client"), eq(users.clientPremium, true)));
  const [totalBookings] = await db
    .select({ count: sql<number>`count(distinct coalesce(${bookings.bubbleId}, concat('local:', ${bookings.id})))` })
    .from(bookings)
    .where(and(eq(bookings.bookingStatus, "Completed"), eq(bookings.deleted, false)));
  const [totalJobs] = await db
    .select({ count: sql<number>`count(distinct coalesce(${jobs.bubbleId}, concat('local:', ${jobs.id})))` })
    .from(jobs);

  // Bubble dashboard revenue = non-deleted completed/paid booking totals.
  const [revenueRow] = await db
    .select({ total: sql<number>`coalesce(sum(coalesce(${bookings.totalClientRate}, ${bookings.clientRate}, 0)), 0)` })
    .from(bookings)
    .where(and(
      eq(bookings.bookingStatus, "Completed"),
      eq(bookings.paymentStatus, "Paid"),
      eq(bookings.deleted, false),
    ));

  // Bubble dashboard commission = non-deleted completed/paid booking gross profit.
  const [commissionRow] = await db
    .select({ total: sql<number>`coalesce(sum(coalesce(${bookings.grossProfit}, 0)), 0)` })
    .from(bookings)
    .where(and(
      eq(bookings.bookingStatus, "Completed"),
      eq(bookings.paymentStatus, "Paid"),
      eq(bookings.deleted, false),
    ));

  // Future revenue = non-deleted live confirmed/unpaid booking totals.
  const [futureRevenueRow] = await db
    .select({ total: sql<number>`coalesce(sum(coalesce(${bookings.totalClientRate}, ${bookings.clientRate}, 0)), 0)` })
    .from(bookings)
    .where(and(
      eq(bookings.bookingStatus, "Confirmed"),
      eq(bookings.paymentStatus, "Unpaid"),
      eq(bookings.deleted, false),
    ));

  return {
    totalUsers: Number(totalUsers?.count ?? 0),
    totalArtists: Number(totalArtists?.count ?? 0),
    totalClients: Number(totalClients?.count ?? 0),
    proArtists: Number(proArtists?.count ?? 0),
    basicArtists: Number(basicArtists?.count ?? 0),
    priorityArtists: Number(priorityArtists?.count ?? 0),
    premiumClients: Number(premiumClients?.count ?? 0),
    totalBookings: Number(totalBookings?.count ?? 0),
    totalJobs: Number(totalJobs?.count ?? 0),
    totalRevenueCents: bookingDollarsToCents(revenueRow?.total),
    totalCommissionCents: bookingDollarsToCents(commissionRow?.total),
    futureRevenueCents: bookingDollarsToCents(futureRevenueRow?.total),
  };
}

/** Admin: list all artists with search + filters */
interface AdminArtistFilters {
  search?: string;
  /** Only Artswrk staff — people who can open the admin dashboard. */
  adminOnly?: boolean;
  locationSearch?: string;
  artistType?: string;
  serviceType?: string;
  state?: string;
  plan?: string;
  affiliationId?: number;
  onboardingStep?: number;
  missingProfilePicture?: boolean;
  stripeConnected?: boolean;
  createdFrom?: Date;
  createdTo?: Date;
  modifiedFrom?: Date;
  modifiedTo?: Date;
}

async function buildAdminArtistConditions(f: AdminArtistFilters) {
  const conditions = [
    eq(users.userRole, "Artist"),
    // Only show artists with at least a name or firstName populated
    or(
      and(isNotNull(users.firstName), sql`${users.firstName} != ''`),
      and(isNotNull(users.name), sql`${users.name} != ''`),
    )!,
  ];
  if (f.adminOnly) conditions.push(eq(users.role, "admin"));
  // Fuzzy search: name/email plus free-text credits ("Wicked", "Rockette", etc.)
  if (f.search) conditions.push(or(
    like(users.name, `%${f.search}%`),
    like(users.firstName, `%${f.search}%`),
    like(users.lastName, `%${f.search}%`),
    like(users.email, `%${f.search}%`),
    like(users.credits, `%${f.search}%`),
  )!);
  if (f.locationSearch) conditions.push(like(users.location, `%${f.locationSearch}%`));
  // masterArtistTypes/masterServiceType store Bubble-matching ids, not names —
  // resolve the filter term first (mirrors getArtistsList's artistType filter).
  if (f.artistType) {
    const ids = await resolveMasterArtistTypeIds([f.artistType]);
    conditions.push(ids.length ? or(...ids.map((id) => like(users.masterArtistTypes, `%${id}%`)))! : sql`1 = 0`);
  }
  if (f.serviceType) {
    const ids = await resolveMasterServiceTypeIds([f.serviceType]);
    conditions.push(ids.length ? or(...ids.map((id) => like(users.masterServiceType, `%${id}%`)))! : sql`1 = 0`);
  }
  if (f.state) conditions.push(like(users.location, `%${f.state}%`));
  if (f.plan === "PRO") conditions.push(eq(users.artswrkPro, true));
  if (f.plan === "Basic") conditions.push(eq(users.artswrkBasic, true));
  if (f.onboardingStep !== undefined) conditions.push(eq(users.onboardingStep, f.onboardingStep));
  if (f.missingProfilePicture) conditions.push(or(isNull(users.profilePicture), eq(users.profilePicture, ""))!);
  if (f.stripeConnected) conditions.push(and(isNotNull(users.artistStripeAccountId), sql`${users.artistStripeAccountId} != ''`)!);
  if (f.createdFrom) conditions.push(sql`${users.createdAt} >= ${f.createdFrom}`);
  if (f.createdTo) conditions.push(sql`${users.createdAt} <= ${f.createdTo}`);
  if (f.modifiedFrom) conditions.push(sql`${users.updatedAt} >= ${f.modifiedFrom}`);
  if (f.modifiedTo) conditions.push(sql`${users.updatedAt} <= ${f.modifiedTo}`);
  if (f.affiliationId) conditions.push(sql`${users.id} IN (SELECT artistUserId FROM user_affiliations WHERE affiliationId = ${f.affiliationId})`);
  return conditions;
}

/** Lightweight: just the ids matching the current Artists admin filters (for "select all N matching"). */
export async function getAdminArtistIds(filters: AdminArtistFilters, cap = 5000): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const where = and(...(await buildAdminArtistConditions(filters)));
  const rows = await db.select({ id: users.id }).from(users).where(where).limit(cap);
  return rows.map(r => r.id);
}

export async function getAdminArtists({
  search,
  locationSearch,
  artistType,
  serviceType,
  state,
  plan,
  affiliationId,
  onboardingStep,
  missingProfilePicture,
  stripeConnected,
  createdFrom,
  createdTo,
  modifiedFrom,
  modifiedTo,
  sortBy = "createdAt",
  sortDir = "desc",
  limit = 50,
  offset = 0,
}: AdminArtistFilters & {
  sortBy?: "createdAt" | "updatedAt" | "name";
  sortDir?: "asc" | "desc";
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { artists: [], total: 0 };

  const where = and(...(await buildAdminArtistConditions({
    search, locationSearch, artistType, serviceType, state, plan, affiliationId,
    onboardingStep, missingProfilePicture, stripeConnected, createdFrom, createdTo, modifiedFrom, modifiedTo,
  })));

  const [countRow] = await db.select({ count: sql<number>`count(*)` }).from(users).where(where);

  const orderCol = sortBy === "updatedAt" ? users.updatedAt : sortBy === "name" ? users.name : users.createdAt;
  const orderExpr = sortDir === "asc" ? asc(orderCol) : desc(orderCol);

  const rawArtists = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
      email: users.email,
      slug: users.slug,
      profilePicture: users.profilePicture,
      location: users.location,
      masterArtistTypes: users.masterArtistTypes,
      masterServiceType: users.masterServiceType,
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      role: users.role,
      onboardingStep: users.onboardingStep,
      artistStripeAccountId: users.artistStripeAccountId,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
      bubbleCreatedAt: users.bubbleCreatedAt,
    })
    .from(users)
    .where(where)
    .orderBy(orderExpr)
    .limit(limit)
    .offset(offset);

  const [typeRows, serviceRows] = await Promise.all([
    db.select({ id: masterArtistTypes.id, bubbleId: masterArtistTypes.bubbleId, name: masterArtistTypes.name }).from(masterArtistTypes),
    db.select({ id: masterServiceTypes.id, bubbleId: masterServiceTypes.bubbleId, name: masterServiceTypes.name }).from(masterServiceTypes),
  ]);
  const nameById = new Map<string, string>();
  for (const r of [...typeRows, ...serviceRows]) nameById.set(r.bubbleId ?? String(r.id), r.name);
  const artists = rawArtists.map((a) => {
    const ids: string[] = [];
    try { ids.push(...JSON.parse(a.masterArtistTypes ?? "[]")); } catch {}
    try { ids.push(...JSON.parse(a.masterServiceType ?? "[]")); } catch {}
    const typeNames = [...new Set(ids.map((id) => nameById.get(id)).filter((n): n is string => !!n))];
    return { ...a, typeNames };
  });

  return { artists, total: Number(countRow?.count ?? 0) };
}

/** Bulk lookup: any users by their local DB ids (for admin bulk actions). */
export async function getUsersByIds(ids: number[]) {
  const db = await getDb();
  if (!db || ids.length === 0) return [];
  return db
    .select({
      id: users.id,
      email: users.email,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
    })
    .from(users)
    .where(inArray(users.id, ids));
}

/** Tag an artist with an affiliation — no-op if already tagged. */
export async function addArtistAffiliation(artistUserId: number, affiliationId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const existing = await db
    .select({ id: userAffiliations.id })
    .from(userAffiliations)
    .where(and(eq(userAffiliations.artistUserId, artistUserId), eq(userAffiliations.affiliationId, affiliationId)))
    .limit(1);
  if (existing.length > 0) return;
  await db.insert(userAffiliations).values({ artistUserId, affiliationId });
}

/** Admin: list all clients with search + filters */
export async function getAdminClients({
  search,
  adminOnly,
  companySearch,
  locationSearch,
  hiringCategory,
  state,
  plan,
  businessType,
  limit = 50,
  offset = 0,
}: {
  search?: string;
  /** Only Artswrk staff — people who can open the admin dashboard. */
  adminOnly?: boolean;
  companySearch?: string;
  locationSearch?: string;
  hiringCategory?: string;
  state?: string;
  plan?: string;
  businessType?: string;
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { clients: [], total: 0 };

  const conditions = [eq(users.userRole, "Client")];
  if (adminOnly) conditions.push(eq(users.role, "admin"));
  if (search) conditions.push(or(
    like(users.name, `%${search}%`),
    like(users.firstName, `%${search}%`),
    like(users.lastName, `%${search}%`),
    like(users.email, `%${search}%`),
  )!);
  if (companySearch) conditions.push(or(
    like(users.clientCompanyName, `%${companySearch}%`),
    sql`EXISTS (SELECT 1 FROM client_companies cc WHERE cc.ownerUserId = ${users.id} AND cc.name LIKE ${`%${companySearch}%`})`,
  )!);
  if (locationSearch) conditions.push(or(
    like(users.location, `%${locationSearch}%`),
    sql`EXISTS (SELECT 1 FROM client_companies cc WHERE cc.ownerUserId = ${users.id} AND cc.locationAddress LIKE ${`%${locationSearch}%`})`,
  )!);
  if (hiringCategory) conditions.push(like(users.hiringCategory, `%${hiringCategory}%`));
  if (state) conditions.push(or(
    like(users.location, `%${state}%`),
    sql`EXISTS (SELECT 1 FROM client_companies cc WHERE cc.ownerUserId = ${users.id} AND cc.locationAddress LIKE ${`%${state}%`})`,
  )!);
  if (plan === "Premium") conditions.push(eq(users.clientPremium, true));
  if (businessType) conditions.push(eq(users.businessOrIndividual, businessType));

  const where = and(...conditions);

  const [countRow] = await db.select({ count: sql<number>`count(*)` }).from(users).where(where);
  const clients = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      name: users.name,
      email: users.email,
      slug: users.slug,
      profilePicture: users.profilePicture,
      location: sql<string | null>`COALESCE(${users.location}, (SELECT cc.locationAddress FROM client_companies cc WHERE cc.ownerUserId = ${users.id} ORDER BY cc.id ASC LIMIT 1))`,
      clientCompanyName: sql<string | null>`COALESCE(${users.clientCompanyName}, (SELECT cc.name FROM client_companies cc WHERE cc.ownerUserId = ${users.id} ORDER BY cc.id ASC LIMIT 1))`,
      clientPremium: users.clientPremium,
      role: users.role,
      hiringCategory: users.hiringCategory,
      businessOrIndividual: users.businessOrIndividual,
      createdAt: users.createdAt,
      bubbleCreatedAt: users.bubbleCreatedAt,
    })
    .from(users)
    .where(where)
    .orderBy(desc(users.createdAt))
    .limit(limit)
    .offset(offset);

  return { clients, total: Number(countRow?.count ?? 0) };
}

/**
 * Make someone an Artswrk admin, or take it away.
 *
 * Admin access is this one column — there has never been a way to grant it
 * except by editing the database. Two things it refuses: removing your own
 * access, which locks you out of the screen you are standing on, and removing
 * the last admin, which locks everyone out.
 */
export async function setUserRole(
  userId: number,
  role: "admin" | "user",
  actingUserId: number,
): Promise<{ admins: number }> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  if (userId === actingUserId) throw new Error("You can't change your own admin access.");

  const [target] = await db.select({ id: users.id, role: users.role, email: users.email })
    .from(users).where(eq(users.id, userId)).limit(1);
  if (!target) throw new Error("Account not found");

  if (role === "user" && target.role === "admin") {
    const [{ count }] = await db.select({ count: sql<number>`count(*)` })
      .from(users).where(eq(users.role, "admin"));
    if (Number(count) <= 1) throw new Error("That's the last admin — promote someone else first.");
  }

  await db.update(users).set({ role } as any).where(eq(users.id, userId));
  const [{ count: admins }] = await db.select({ count: sql<number>`count(*)` })
    .from(users).where(eq(users.role, "admin"));
  return { admins: Number(admins) };
}

/** Admin: list all jobs with search + filters */
export async function getAdminJobs({
  networkStatus,
  search,
  companySearch,
  artistSearch,
  locationSearch,
  service,
  status,
  state,
  applicants,
  boosted,
  limit = 50,
  offset = 0,
}: {
  networkStatus?: string;
  search?: string;
  companySearch?: string;
  artistSearch?: string;
  locationSearch?: string;
  service?: string;
  status?: string;
  state?: string;
  /** "none" = nobody has applied yet (what outreach works from); "some" = at least one. */
  applicants?: "none" | "some";
  /** "live" = boosted and still running; "expired" = boosted, now over; "any" = ever boosted. */
  boosted?: "live" | "expired" | "any";
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { jobs: [], total: 0 };

  const conditions: ReturnType<typeof eq>[] = [];
  if (search) conditions.push(like(users.name, `%${search}%`) as any);
  if (companySearch) conditions.push(like(users.clientCompanyName, `%${companySearch}%`) as any);
  if (locationSearch) conditions.push(like(jobs.locationAddress, `%${locationSearch}%`) as any);
  if (status) conditions.push(eq(jobs.requestStatus, status) as any);
  // A boost with no end date has not expired; it never had a finish line.
  if (boosted === "any") conditions.push(sql`${jobs.isBoosted} = 1` as any);
  if (boosted === "live") conditions.push(sql`${jobs.isBoosted} = 1 AND (${jobs.boostEndDate} IS NULL OR ${jobs.boostEndDate} > NOW())` as any);
  if (boosted === "expired") conditions.push(sql`${jobs.isBoosted} = 1 AND ${jobs.boostEndDate} <= NOW()` as any);
  // "(none)" targets the legacy rows whose networkStatus is NULL — they behave
  // as suppressed but are invisible to an equality filter.
  if (networkStatus === "(none)") conditions.push(sql`${jobs.networkStatus} IS NULL` as any);
  else if (networkStatus) conditions.push(eq(jobs.networkStatus, networkStatus as any) as any);
  if (state) conditions.push(like(jobs.locationAddress, `%${state}%`) as any);
  // Filtering on the applicant count has to happen in SQL, not after paging, or
  // "no applicants yet" would only search within the current page.
  if (applicants === "none") conditions.push(sql`NOT EXISTS (SELECT 1 FROM interested_artists ia WHERE ia.jobId = ${jobs.id})` as any);
  else if (applicants === "some") conditions.push(sql`EXISTS (SELECT 1 FROM interested_artists ia WHERE ia.jobId = ${jobs.id})` as any);

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(jobs)
    .leftJoin(users, eq(jobs.clientUserId, users.id))
    .where(where);

  const rows = await db
    .select({
      id: jobs.id,
      description: jobs.description,
      locationAddress: jobs.locationAddress,
      requestStatus: jobs.requestStatus,
      // Job-alert queue state, so admin can see at a glance which jobs are
      // waiting to be emailed, which have gone out, and which are held back.
      networkStatus: jobs.networkStatus,
      networkSentAt: jobs.networkSentAt,
      // So admin can see at a glance which jobs still need artists sent to them.
      applicantCount: sql<number>`(SELECT COUNT(*) FROM interested_artists ia WHERE ia.jobId = ${jobs.id})`,
      title: jobs.title,
      bubbleId: jobs.bubbleId,
      clientHourlyRate: jobs.clientHourlyRate,
      isHourly: jobs.isHourly,
      openRate: jobs.openRate,
      // What a boost cost and when it ran. Spend is budget x days, which is
      // also what was charged, so the list can total it without a join.
      isBoosted: jobs.isBoosted,
      boostDailyBudget: jobs.boostDailyBudget,
      boostDurationDays: jobs.boostDurationDays,
      boostStartDate: jobs.boostStartDate,
      boostEndDate: jobs.boostEndDate,
      startDate: jobs.startDate,
      createdAt: jobs.createdAt,
      bubbleCreatedAt: jobs.bubbleCreatedAt,
      clientUserId: jobs.clientUserId,
      clientEmail: jobs.clientEmail,
      // client info
      clientName: users.name,
      clientFirstName: users.firstName,
      clientLastName: users.lastName,
      clientCompanyName: users.clientCompanyName,
    })
    .from(jobs)
    .leftJoin(users, eq(jobs.clientUserId, users.id))
    .where(where)
    .orderBy(desc(jobs.createdAt))
    .limit(limit)
    .offset(offset);

  return { jobs: rows, total: Number(countRow?.count ?? 0) };
}

/** Admin: list all bookings with filters */
export async function getAdminBookings({
  upcoming,
  paymentStatus,
  bookingStatus,
  search,
  rateType,
  limit = 50,
  offset = 0,
}: {
  upcoming?: boolean;
  paymentStatus?: string;
  bookingStatus?: string;
  /** Matches an artist name, a client name, a company, or a booking id. */
  search?: string;
  rateType?: "hourly" | "flat";
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { bookings: [], total: 0 };

  // The list used to select straight off `bookings` with no joins at all, so
  // it could only ever show "Client #1020767 / Artist #780227". It also
  // accepted artistSearch/clientSearch/companySearch and then never used them,
  // so searching silently did nothing.
  const clauses: any[] = [sql`b.deleted = 0`];
  if (upcoming === true) clauses.push(sql`b.startDate >= NOW()`);
  if (upcoming === false) clauses.push(sql`b.startDate < NOW()`);
  if (paymentStatus) clauses.push(sql`b.paymentStatus = ${paymentStatus}`);
  if (bookingStatus) clauses.push(sql`b.bookingStatus = ${bookingStatus}`);
  if (rateType) clauses.push(sql`b.rateType = ${rateType}`);

  const term = (search ?? "").trim();
  if (term) {
    // LOWER() on both sides: every text column here is utf8mb4_bin, so a plain
    // LIKE is case-sensitive and "mckell" would miss "McKell".
    const like = `%${term.toLowerCase()}%`;
    const asId = Number(term.replace(/^#/, ""));
    const idMatch = Number.isFinite(asId) && asId > 0 ? sql`OR b.id = ${asId}` : sql``;
    clauses.push(sql`(
      LOWER(COALESCE(a.name, CONCAT(COALESCE(a.firstName,''), ' ', COALESCE(a.lastName,'')))) LIKE ${like}
      OR LOWER(COALESCE(c.name, CONCAT(COALESCE(c.firstName,''), ' ', COALESCE(c.lastName,'')))) LIKE ${like}
      OR LOWER(COALESCE(c.clientCompanyName, '')) LIKE ${like}
      OR LOWER(COALESCE(a.email, '')) LIKE ${like}
      OR LOWER(COALESCE(c.email, '')) LIKE ${like}
      ${idMatch}
    )`);
  }
  const where = sql.join(clauses, sql` AND `);
  const joins = sql`
    FROM bookings b
    LEFT JOIN users a ON a.id = b.artistUserId
    LEFT JOIN users c ON c.id = b.clientUserId
    WHERE ${where}`;

  const [countRows] = await db.execute(sql`SELECT COUNT(*) AS n ${joins}`);
  const total = Number((countRows as unknown as Array<{ n: number }>)[0]?.n ?? 0);

  const [rows] = await db.execute(sql`
    SELECT
      b.id, b.startDate, b.endDate, b.bookingStatus, b.paymentStatus,
      b.rateType, b.hourlyRate, b.flatRate, b.hours,
      b.clientRate, b.artistRate, b.totalClientRate, b.totalArtistRate,
      b.invoiceTotalCents, b.invoicePaidAt, b.externalPayment,
      b.recurringSeriesId, b.isAdminBooking, b.isRecurring,
      b.clientUserId, b.artistUserId, b.jobId, b.createdAt,
      a.name AS artistName, a.firstName AS artistFirstName, a.lastName AS artistLastName,
      a.profilePicture AS artistPhoto, a.email AS artistEmail,
      c.name AS clientName, c.firstName AS clientFirstName, c.lastName AS clientLastName,
      c.clientCompanyName, c.profilePicture AS clientPhoto, c.email AS clientEmail
    ${joins}
    -- Upcoming reads forwards from today: the booking happening tomorrow is
    -- the one you act on, not the one eight months out. Past and All read
    -- backwards, newest first, which is how you look for what just happened.
    ORDER BY b.startDate ${upcoming === true ? sql`ASC` : sql`DESC`}
    LIMIT ${limit} OFFSET ${offset}`);

  return { bookings: rows as unknown as any[], total };
}

/** Admin: single booking with full client + artist + job info */
export async function getAdminBookingById(bookingId: number) {
  const db = await getDb();
  if (!db) return null;

  const rows = await db.execute(sql`
    SELECT
      b.id, b.bubbleId,
      b.jobId, b.interestedArtistId,
      b.clientUserId, b.artistUserId,
      b.bookingStatus, b.paymentStatus,
      b.clientRate, b.artistRate, b.totalClientRate, b.totalArtistRate,
      b.grossProfit, b.stripeFee, b.postFeeRevenue,
      b.manualArtistTotal, b.manualClientTotal, b.manualTotalsReason, b.manualTotalsSetAt,
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy, b.proposedRateAt, b.proposedRateReason,
      b.hours, b.externalPayment,
      -- The admin booking controls decide what is allowed from these: whether
      -- money has moved, whether an invoice is out, and the unit rate to
      -- prefill. Without them "paid" was inferred from paymentStatus alone and
      -- the "invoice out" warning could never fire.
      b.rateType, b.hourlyRate, b.flatRate,
      b.invoicePaidAt, b.artswrkInvoiceSubmittedAt, b.invoicePaymentToken,
      b.invoiceTotalCents, b.paymentMethod,
      b.cancelledAt, b.cancelledByRole, b.cancellationReason, b.cancellationNoticeHours,
      b.startDate, b.endDate,
      b.locationAddress, b.description,
      b.stripeCheckoutUrl,
      b.createdAt, b.bubbleCreatedAt,

      c.id AS clientId,
      c.name AS clientName,
      c.firstName AS clientFirstName,
      c.lastName AS clientLastName,
      c.email AS clientEmail,
      c.clientCompanyName,
      c.profilePicture AS clientProfilePicture,
      c.location AS clientLocation,

      a.id AS artistId,
      a.name AS artistName,
      a.firstName AS artistFirstName,
      a.lastName AS artistLastName,
      a.email AS artistEmail,
      a.profilePicture AS artistProfilePicture,
      a.location AS artistLocation,
      a.slug AS artistSlug,

      j.id AS jobId2,
      j.description AS jobDescription,
      j.requestStatus AS jobStatus,
      j.locationAddress AS jobLocation,
      -- hiringCategory lives on the CLIENT, not the job. Selecting it off j
      -- made the whole query throw "Unknown column 'j.hiringcategory'", which
      -- is why the admin booking detail page would not load at all.
      c.hiringCategory AS jobHiringCategory,
      j.clientHourlyRate AS jobClientRate,
      j.bubbleCreatedAt AS jobCreatedAt
    FROM bookings b
    LEFT JOIN users c ON b.clientUserId = c.id
    LEFT JOIN users a ON b.artistUserId = a.id
    LEFT JOIN jobs j ON b.jobId = j.id
    WHERE b.id = ${bookingId}
    LIMIT 1
  `);

  // db.execute resolves to [rows, fields], so (rows)[0] was the ROWS
  // ARRAY rather than the first row -- every field came back undefined
  // even once the query itself ran.
  const [resultRows] = rows as unknown as [any[], unknown];
  const row = resultRows?.[0];
  if (!row) return null;
  return row;
}

/** Admin: payments for a specific booking */
export async function getAdminBookingPayments(bookingId: number) {
  const db = await getDb();
  if (!db) return [];

  const rows = await db.execute(sql`
    SELECT
      p.id, p.stripeId, p.status, p.stripeStatus,
      p.stripeAmount, p.stripeApplicationFeeAmount,
      p.stripeCardBrand, p.stripeCardLast4, p.stripeCardName,
      p.stripeDescription, p.stripeReceiptUrl, p.stripeRefundUrl,
      p.paymentDate, p.createdAt,
      u.name AS clientName,
      u.firstName AS clientFirstName,
      u.lastName AS clientLastName,
      u.email AS clientEmail
    FROM payments p
    LEFT JOIN users u ON p.clientUserId = u.id
    WHERE p.bookingId = ${bookingId}
    ORDER BY COALESCE(p.paymentDate, p.createdAt) DESC
  `);
  return rows as any[];
}

/** Admin: single payment with booking + client info */
export async function getAdminPaymentById(paymentId: number) {
  const db = await getDb();
  if (!db) return null;

  const rows = await db.execute(sql`
    SELECT
      p.id, p.stripeId, p.status, p.stripeStatus,
      p.stripeAmount, p.stripeApplicationFeeAmount,
      p.stripeCardBrand, p.stripeCardLast4, p.stripeCardName,
      p.stripeDescription, p.stripeReceiptUrl, p.stripeRefundUrl,
      p.paymentDate, p.createdAt, p.bookingId, p.clientUserId,

      u.name AS clientName,
      u.firstName AS clientFirstName,
      u.lastName AS clientLastName,
      u.email AS clientEmail,
      u.clientCompanyName,
      u.profilePicture AS clientProfilePicture,

      b.bookingStatus, b.paymentStatus AS bookingPaymentStatus,
      b.clientRate, b.artistRate, b.grossProfit,
      b.manualArtistTotal, b.manualClientTotal, b.manualTotalsReason, b.manualTotalsSetAt,
       b.proposedHourlyRate, b.proposedFlatRate, b.proposedRateBy, b.proposedRateAt, b.proposedRateReason,
      b.startDate, b.endDate,
      b.jobId AS bookingJobId,
      b.artistUserId AS bookingArtistUserId,

      a.name AS artistName,
      a.firstName AS artistFirstName,
      a.lastName AS artistLastName,
      a.email AS artistEmail,
      a.profilePicture AS artistProfilePicture,
      a.slug AS artistSlug
    FROM payments p
    LEFT JOIN users u ON p.clientUserId = u.id
    LEFT JOIN bookings b ON p.bookingId = b.id
    LEFT JOIN users a ON b.artistUserId = a.id
    WHERE p.id = ${paymentId}
    LIMIT 1
  `);

  const row = (rows as any[])[0];
  if (!row) return null;
  return row;
}

/** Admin: recent payments paginated */
// ── Premium Jobs helpers ────────────────────────────────────────────────────

/**
 * Get all premium jobs created by a specific user (enterprise client).
 * Returns full job details ordered by creation date desc.
 */
/**
 * Get a single premium job by its ID.
 */
export async function getPremiumJobById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select()
    .from(premiumJobs)
    .where(eq(premiumJobs.id, id))
    .limit(1);
  return rows[0] ?? null;
}

export async function getPremiumJobsByUserId(userId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(premiumJobs)
    .where(eq(premiumJobs.createdByUserId, userId))
    .orderBy(desc(sql`COALESCE(${premiumJobs.bubbleCreatedAt}, ${premiumJobs.createdAt})`));
}

/**
 * Get all premium jobs (for admin or public browse).
 */
export async function getAllPremiumJobs({
  limit = 50,
  offset = 0,
  status,
  search,
  clientUserId,
}: {
  limit?: number;
  offset?: number;
  status?: string;
  search?: string;
  clientUserId?: number;
} = {}) {
  const db = await getDb();
  if (!db) return { jobs: [], total: 0 };

  // Build WHERE conditions
  const conditions = [];
  if (status) conditions.push(eq(premiumJobs.status, status));
  if (clientUserId) conditions.push(eq(premiumJobs.createdByUserId, clientUserId));
  if (search) {
    const like = `%${search}%`;
    conditions.push(
      sql`(${premiumJobs.company} LIKE ${like} OR ${premiumJobs.serviceType} LIKE ${like} OR ${premiumJobs.category} LIKE ${like})`
    );
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  // Also fetch interested artist counts per job
  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(premiumJobs)
    .where(where);

  const rows = await db
    .select()
    .from(premiumJobs)
    .where(where)
    .orderBy(desc(sql`COALESCE(${premiumJobs.bubbleCreatedAt}, ${premiumJobs.createdAt})`))
    .limit(limit)
    .offset(offset);

  // Fetch interested artist counts for these jobs
  const jobIds = rows.map((j) => j.id);
  let countMap: Record<number, number> = {};
  if (jobIds.length > 0) {
    const counts = await db
      .select({
        premiumJobId: premiumJobInterestedArtists.premiumJobId,
        count: sql<number>`count(*)`,
      })
      .from(premiumJobInterestedArtists)
      .where(sql`${premiumJobInterestedArtists.premiumJobId} IN (${sql.join(jobIds.map((id) => sql`${id}`), sql`, `)})`)
      .groupBy(premiumJobInterestedArtists.premiumJobId);
    for (const c of counts) countMap[c.premiumJobId] = Number(c.count);
  }

  return {
    jobs: rows.map((j) => ({ ...j, interestedCount: countMap[j.id] ?? 0 })),
    total: Number(countRow?.count ?? 0),
  };
}

/**
 * Get interested artists for a specific premium job.
 */
export async function getPremiumJobInterestedArtists(premiumJobId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: premiumJobInterestedArtists.id,
      premiumJobId: premiumJobInterestedArtists.premiumJobId,
      artistUserId: premiumJobInterestedArtists.artistUserId,
      bubbleArtistId: premiumJobInterestedArtists.bubbleArtistId,
      createdAt: premiumJobInterestedArtists.createdAt,
      // application-specific fields
      message: premiumJobInterestedArtists.message,
      rate: premiumJobInterestedArtists.rate,
      resumeLink: premiumJobInterestedArtists.resumeLink,
      status: premiumJobInterestedArtists.status,
      bubbleInterestedArtistId: premiumJobInterestedArtists.bubbleInterestedArtistId,
      // artist info
      artistName: users.name,
      artistFirstName: users.firstName,
      artistLastName: users.lastName,
      artistEmail: users.email,
      artistProfilePicture: users.profilePicture,
      artistLocation: users.location,
      artistBio: users.bio,
      artistDisciplines: users.artistDisciplines,
      artistSlug: users.slug,
      artswrkPro: users.artswrkPro,
    })
    .from(premiumJobInterestedArtists)
    .leftJoin(users, eq(premiumJobInterestedArtists.artistUserId, users.id))
    .where(eq(premiumJobInterestedArtists.premiumJobId, premiumJobId));
}

/**
 * Get all interested artists across all premium jobs created by a user.
 */
export async function getPremiumInterestedArtistsByCreatorId(creatorUserId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: premiumJobInterestedArtists.id,
      premiumJobId: premiumJobInterestedArtists.premiumJobId,
      artistUserId: premiumJobInterestedArtists.artistUserId,
      bubbleArtistId: premiumJobInterestedArtists.bubbleArtistId,
      createdAt: premiumJobInterestedArtists.createdAt,
      // job info
      jobTitle: premiumJobs.serviceType,
      jobCompany: premiumJobs.company,
      // artist info
      artistName: users.name,
      artistFirstName: users.firstName,
      artistLastName: users.lastName,
      artistProfilePicture: users.profilePicture,
      artistLocation: users.location,
      artswrkPro: users.artswrkPro,
    })
    .from(premiumJobInterestedArtists)
    .innerJoin(premiumJobs, eq(premiumJobInterestedArtists.premiumJobId, premiumJobs.id))
    .leftJoin(users, eq(premiumJobInterestedArtists.artistUserId, users.id))
    .where(eq(premiumJobs.createdByUserId, creatorUserId))
    .orderBy(desc(premiumJobInterestedArtists.createdAt));
}

export async function getAdminPayments({
  limit = 50,
  offset = 0,
}: {
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { payments: [], total: 0 };

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(payments)
    .where(sql`${payments.id} IN ${DEDUPED_PAYMENT_IDS}`);

  const rows = await db
    .select({
      id: payments.id,
      stripeId: payments.stripeId,
      status: payments.status,
      stripeStatus: payments.stripeStatus,
      stripeAmount: payments.stripeAmount,
      stripeApplicationFeeAmount: payments.stripeApplicationFeeAmount,
      paymentDate: payments.paymentDate,
      createdAt: payments.createdAt,
      clientUserId: payments.clientUserId,
      bookingId: payments.bookingId,
      // client info
      clientName: users.name,
      clientFirstName: users.firstName,
      clientLastName: users.lastName,
      clientCompanyName: users.clientCompanyName,
    })
    .from(payments)
    .leftJoin(users, eq(payments.clientUserId, users.id))
    .where(sql`${payments.id} IN ${DEDUPED_PAYMENT_IDS}`)
    .orderBy(desc(payments.createdAt))
    .limit(limit)
    .offset(offset);

  return { payments: rows, total: Number(countRow?.count ?? 0) };
}

/**
 * Get all enterprise clients with their job and interested artist counts.
 */
export async function getEnterpriseClients(opts: {
  search?: string;
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { clients: [], total: 0 };

  const { search, limit = 50, offset = 0 } = opts;

  const conditions = [eq(users.enterprise, true)];
  if (search) {
    conditions.push(
      sql`(${users.name} LIKE ${`%${search}%`} OR ${users.email} LIKE ${`%${search}%`} OR ${users.clientCompanyName} LIKE ${`%${search}%`})`
    );
  }

  const where = conditions.length > 1 ? and(...conditions) : conditions[0];

  const countRows = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(users)
    .where(where);
  const countRow = countRows[0];

  // Get enterprise clients with job counts
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      clientCompanyName: users.clientCompanyName,
      location: users.location,
      profilePicture: users.profilePicture,
      enterpriseLogoUrl: users.enterpriseLogoUrl,
      enterpriseDescription: users.enterpriseDescription,
      enterprisePlan: users.enterprisePlan,
      enterpriseSubInterval: users.enterpriseSubInterval,
      enterpriseStripeCustomerId: users.enterpriseStripeCustomerId,
      enterpriseStripeSubscriptionId: users.enterpriseStripeSubscriptionId,
      hiringCategory: users.hiringCategory,
      businessType: users.businessType,
      website: users.website,
      instagram: users.instagram,
      bubbleId: users.bubbleId,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(where)
    .orderBy(asc(users.name))
    .limit(limit)
    .offset(offset);

  // For each client, get their job count and interested artist count
  const enriched = await Promise.all(
    rows.map(async (client) => {
      const jobCountRows = await db
        .select({ count: sql<number>`COUNT(*)` })
        .from(premiumJobs)
        .where(eq(premiumJobs.createdByUserId, client.id));
      const jobCount = jobCountRows[0];

      const artistCountRows = await db
        .select({ count: sql<number>`COUNT(DISTINCT ${premiumJobInterestedArtists.artistUserId})` })
        .from(premiumJobInterestedArtists)
        .innerJoin(premiumJobs, eq(premiumJobInterestedArtists.premiumJobId, premiumJobs.id))
        .where(eq(premiumJobs.createdByUserId, client.id));
      const artistCount = artistCountRows[0];

      return {
        ...client,
        jobCount: Number(jobCount?.count ?? 0),
        interestedArtistCount: Number(artistCount?.count ?? 0),
      };
    })
  );

  return { clients: enriched, total: Number(countRow?.count ?? 0) };
}

// ── Client Companies ──────────────────────────────────────────────────────────

/**
 * Save an account's logo everywhere a screen might read it from.
 *
 * The picture for one account lives in three columns — users.enterpriseLogoUrl,
 * users.profilePicture and client_companies.logo — and different pages read
 * different ones (the enterprise dashboard the first, messaging the second, the
 * public company page the third). Writing one left the others stale.
 *
 * A company keeps its own logo if it has one that isn't the account's old
 * picture: a multi-brand account like Ensemble Schools has a logo per company
 * and must not have them flattened to one.
 */
export async function saveAccountLogo(userId: number, url: string): Promise<{ companiesUpdated: number }> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  const [current] = await db
    .select({ enterpriseLogoUrl: users.enterpriseLogoUrl, profilePicture: users.profilePicture })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const previous = [current?.enterpriseLogoUrl, current?.profilePicture].filter(Boolean) as string[];

  await db.update(users)
    .set({ enterpriseLogoUrl: url, profilePicture: url } as any)
    .where(eq(users.id, userId));

  const companies = await db
    .select({ id: clientCompanies.id, logo: clientCompanies.logo })
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, userId));

  const toUpdate = companies.filter((c) => !c.logo || previous.includes(c.logo));
  for (const company of toUpdate) {
    await db.update(clientCompanies)
      .set({ logo: url } as any)
      .where(eq(clientCompanies.id, company.id));
  }

  return { companiesUpdated: toUpdate.length };
}

/** Get all client companies for an enterprise user */
export async function getClientCompaniesByUserId(userId: number): Promise<ClientCompany[]> {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, userId))
    .orderBy(asc(clientCompanies.name));
}

/** Create a new premium job */
export async function createPremiumJob(data: {
  serviceType: string;
  company: string;
  logo?: string | null;
  category?: string | null;
  location?: string | null;
  /** Structured Google Places data resolved from `location`. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  budget?: string | null;
  workFromAnywhere?: boolean;
  description?: string | null;
  applyEmail?: string | null;
  applyLink?: string | null;
  applyDirect?: boolean;
  createdByUserId: number;
  bubbleClientCompanyId?: string | null;
  /** Bubble master_service_type id + its parent artist type. What makes a PRO
   *  job matchable to artists at all — `serviceType` above is the free-text
   *  job title ("Awards Coordinator | Multiple Dates"), not a taxonomy value. */
  masterServiceTypeId?: string | null;
  bubbleArtistTypeId?: string | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(premiumJobs).values({
    serviceType: data.serviceType,
    company: data.company,
    logo: data.logo ?? null,
    category: data.category ?? null,
    location: data.location ?? null,
    locationLat: data.locationLat ?? null,
    locationLng: data.locationLng ?? null,
    locationCity: data.locationCity ?? null,
    locationState: data.locationState ?? null,
    locationPlaceId: data.locationPlaceId ?? null,
    budget: data.budget ?? null,
    workFromAnywhere: data.workFromAnywhere === true,
    description: data.description ?? null,
    applyEmail: data.applyEmail ?? null,
    applyLink: data.applyLink ?? null,
    applyDirect: data.applyDirect === true,
    createdByUserId: data.createdByUserId,
    bubbleClientCompanyId: data.bubbleClientCompanyId ?? null,
    masterServiceTypeId: data.masterServiceTypeId ?? null,
    bubbleArtistTypeId: data.bubbleArtistTypeId ?? null,
    status: "Active",
    // PRO jobs are created Active, so they join the queue immediately.
    networkStatus: "pending",
  });
  // @ts-ignore
  return result[0].insertId;
}

// ── Artist Dashboard ──────────────────────────────────────────────────────────

/** Get jobs feed for artist dashboard (active/open jobs with client info) */
/**
 * Split stored type values into ids and names. Types are meant to be stored as
 * Bubble ids (or a numeric id for types created on the new site), but some
 * migrated rows and older onboarding saves hold display names instead.
 */
export function splitTypeValues(values: string[]): { ids: string[]; names: string[] } {
  const ids: string[] = [];
  const names: string[] = [];
  for (const value of values) {
    const v = value.trim();
    if (!v) continue;
    if (/^\d{10,}x\d+$/.test(v) || /^\d+$/.test(v)) ids.push(v);
    else names.push(v);
  }
  return { ids, names };
}

/** Ids as-is, names resolved to ids; names with no matching type are dropped. */
async function normalizeTypeIds(values: string[], resolveNames: (names: string[]) => Promise<string[]>): Promise<string[]> {
  const { ids, names } = splitTypeValues(values);
  if (!names.length) return ids;
  return [...new Set([...ids, ...(await resolveNames(names))])];
}

export async function getArtistJobsFeed(
  limit = 20,
  offset = 0,
  lat?: number,
  lng?: number,
  artistUserId?: number,
  /** Fall back to the artist's saved profile location when no lat/lng is sent. */
  useSavedLocation = false,
): Promise<{
  id: number;
  title: string | null;
  description: string | null;
  dateType: string | null;
  startDate: string | null;
  endDate: string | null;
  isHourly: boolean | null;
  openRate: boolean | null;
  artistHourlyRate: number | null;
  clientHourlyRate: number | null;
  createdAt: Date | null;
  clientCompanyName: string | null;
  clientName: string | null;
  clientLogo: string | null;
  locationAddress: string | null;
  locationLat: string | null;
  locationLng: string | null;
  slug: string | null;
}[]> {
  const db = await getDb();
  if (!db) return [];

  // Radius center: the caller's lat/lng when sent; otherwise, when asked, the
  // artist's saved profile location — so a New York artist sees New York jobs
  // without sharing device location, and Run As shows what the artist sees.
  let centerLat = lat;
  let centerLng = lng;

  // Personalization — mirrors the "Jobs for You" list filter in Bubble:
  // Current User's Master Artist Types contains This Request's artist type,
  // AND Current User's List of Master Services contains This Request's
  // master service type. A job missing one of those fields isn't restricted
  // on that dimension (rather than being excluded outright), and an artist
  // with no preferences set sees everything unfiltered.
  let personalizationClause = "";
  if (artistUserId != null) {
    const [artist] = await db
      .select({
        masterArtistTypes: users.masterArtistTypes,
        masterServiceType: users.masterServiceType,
        locationLat: users.locationLat,
        locationLng: users.locationLng,
      })
      .from(users)
      .where(eq(users.id, artistUserId))
      .limit(1);
    const parseIds = (val: string | null | undefined): string[] => {
      if (!val) return [];
      try {
        const parsed = JSON.parse(val);
        return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string" && v) : [];
      } catch {
        return [];
      }
    };
    // A name never matches a job's type id, so resolve names before filtering.
    const artistTypeIds = await normalizeTypeIds(parseIds(artist?.masterArtistTypes), resolveMasterArtistTypeIds);
    const serviceIds = await normalizeTypeIds(parseIds(artist?.masterServiceType), resolveMasterServiceTypeIds);
    if (useSavedLocation && (centerLat == null || centerLng == null)) {
      const savedLat = Number.parseFloat(artist?.locationLat ?? "");
      const savedLng = Number.parseFloat(artist?.locationLng ?? "");
      if (Number.isFinite(savedLat) && Number.isFinite(savedLng)) {
        centerLat = savedLat;
        centerLng = savedLng;
      }
    }
    const escapeSql = (s: string) => s.replace(/'/g, "''");
    if (artistTypeIds.length > 0) {
      const list = artistTypeIds.map((id) => `'${escapeSql(id)}'`).join(",");
      personalizationClause += ` AND (j.bubbleArtistTypeId IS NULL OR j.bubbleArtistTypeId IN (${list}))`;
    }
    if (serviceIds.length > 0) {
      const list = serviceIds.map((id) => `'${escapeSql(id)}'`).join(",");
      personalizationClause += ` AND (j.masterServiceTypeId IS NULL OR j.masterServiceTypeId IN (${list}))`;
    }
  }

  const radiusClause = (centerLat != null && centerLng != null)
    ? `AND (j.locationLat IS NULL OR j.locationLng IS NULL OR
        (6371 * acos(LEAST(1.0, cos(radians(${centerLat})) * cos(radians(CAST(j.locationLat AS DECIMAL(10,6))))
          * cos(radians(CAST(j.locationLng AS DECIMAL(10,6))) - radians(${centerLng}))
          + sin(radians(${centerLat})) * sin(radians(CAST(j.locationLat AS DECIMAL(10,6))))))) <= 80.467)`
    : "";

  const rows = await db.execute(
     `SELECT j.id, j.slug, j.title, j.description, j.dateType, ${utcIsoSql('j.startDate')} AS startDate, ${utcIsoSql('j.endDate')} AS endDate,
     j.isHourly, j.openRate, j.artistHourlyRate, j.clientHourlyRate, j.createdAt,
     j.locationAddress, j.locationLat, j.locationLng,
     j.isBoosted, j.boostEndDate,
     COALESCE(c.name, u.clientCompanyName) as clientCompanyName,
     COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.firstName,''), ' ', COALESCE(u.lastName,''))), ''), u.name) as clientName,
     COALESCE(c.logo, u.enterpriseLogoUrl, u.profilePicture) as clientLogo
     FROM jobs j
     LEFT JOIN users u ON j.clientUserId = u.id
     LEFT JOIN client_companies c ON j.clientCompanyId = c.id
     WHERE j.requestStatus = 'Active' AND (j.direct IS NULL OR j.direct = 0)
     ${radiusClause}
     ${personalizationClause}
     ORDER BY (j.isBoosted = 1 AND (j.boostEndDate IS NULL OR j.boostEndDate > NOW())) DESC, COALESCE(j.bubbleCreatedAt, j.createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

export async function getMyAffiliations(userId: number): Promise<{ display: string; logoUrl: string | null }[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT a.display, a.logoUrl
     FROM user_affiliations ua
     JOIN affiliations a ON ua.affiliationId = a.id
     WHERE ua.artistUserId = ${userId}
     ORDER BY a.display ASC`
  );
  return (rows[0] as unknown as any[]);
}

/** Get PRO jobs feed for artist dashboard (active premium jobs) */
export async function getArtistProJobsFeed(limit = 20, offset = 0): Promise<{
  id: number;
  serviceType: string | null;
  company: string | null;
  logo: string | null;
  workFromAnywhere: boolean | null;
  budget: string | null;
  location: string | null;
  description: string | null;
  category: string | null;
  createdAt: Date | null;
}[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT id, serviceType, company, logo, workFromAnywhere, budget, location, description, category, createdAt
     FROM premium_jobs
     WHERE status = 'Active'
     ORDER BY COALESCE(bubbleCreatedAt, createdAt) DESC
     LIMIT ${limit} OFFSET ${offset}`
  );
  return (rows[0] as unknown as any[]);
}

/** Get all PRO job applications for an artist */
export async function getArtistProApplications(artistUserId: number): Promise<{
  id: number;
  status: string | null;
  serviceType: string | null;
  company: string | null;
  logo: string | null;
  workFromAnywhere: boolean | null;
  budget: string | null;
  location: string | null;
  premiumJobId: number;
}[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT pjia.id, pjia.status, pj.serviceType, pj.company, pj.logo, pj.workFromAnywhere, pj.budget, pj.location, pjia.premiumJobId
     FROM premium_job_interested_artists pjia
     JOIN premium_jobs pj ON pjia.premiumJobId = pj.id
     WHERE pjia.artistUserId = ${artistUserId}
     ORDER BY pjia.id DESC`
  );
  return (rows[0] as unknown as any[]);
}

/** Get bookings for an artist */
export async function getArtistBookings(artistUserId: number): Promise<{
  id: number;
  bookingStatus: string | null;
  paymentStatus: string | null;
  clientRate: string | null;
  artistRate: string | null;
  startDate: Date | null;
  endDate: Date | null;
  locationAddress: string | null;
  clientCompanyName: string | null;
  clientName: string | null;
}[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT b.id, b.bookingStatus, b.paymentStatus, b.clientRate, b.artistRate, b.startDate, b.endDate, b.locationAddress,
     b.description, b.isAdminBooking, b.isRecurring, b.hours,
     u.clientCompanyName,
     COALESCE(NULLIF(TRIM(CONCAT(COALESCE(u.firstName,''), ' ', COALESCE(u.lastName,''))), ''), u.name) as clientName
     FROM bookings b
     LEFT JOIN users u ON b.clientUserId = u.id
     WHERE b.artistUserId = ${artistUserId} AND b.deleted = false
     ORDER BY b.startDate DESC
     LIMIT 50`
  );
  return (rows[0] as unknown as any[]);
}

/** Get payments for an artist (via bookings) */
export async function getArtistPayments(artistUserId: number): Promise<{
  id: number;
  stripeAmount: number | null;
  status: string | null;
  paymentDate: Date | null;
  createdAt: Date | null;
  clientCompanyName: string | null;
  stripeCardBrand: string | null;
  stripeCardLast4: string | null;
  stripeReceiptUrl: string | null;
}[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT p.id, p.stripeAmount, p.status, p.paymentDate, p.createdAt, p.stripeCardBrand, p.stripeCardLast4, p.stripeReceiptUrl, u.clientCompanyName
     FROM payments p
     JOIN bookings b ON p.bookingId = b.id
     LEFT JOIN users u ON p.clientUserId = u.id
     WHERE b.artistUserId = ${artistUserId}
     ORDER BY p.createdAt DESC
     LIMIT 50`
  );
  return (rows[0] as unknown as any[]);
}

// ─── Password Reset Tokens ────────────────────────────────────────────────────

export async function createPasswordResetToken(userId: number, token: string, expiresAt: Date): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  // Delete any existing tokens for this user first (one active token at a time)
  await db.execute(`DELETE FROM password_reset_tokens WHERE userId = ${userId}`);
  const expiresStr = expiresAt.toISOString().slice(0, 19).replace('T', ' ');
  await db.execute(`INSERT INTO password_reset_tokens (userId, token, expiresAt) VALUES (${userId}, '${token}', '${expiresStr}')`);
}

export async function getPasswordResetToken(token: string): Promise<{ userId: number; expiresAt: Date } | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.execute(`SELECT userId, expiresAt FROM password_reset_tokens WHERE token = '${token}' LIMIT 1`);
  const row = (rows[0] as unknown as any[])[0];
  if (!row) return null;
  return { userId: row.userId, expiresAt: new Date(row.expiresAt) };
}

export async function deletePasswordResetToken(token: string): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.execute(`DELETE FROM password_reset_tokens WHERE token = '${token}'`);
}


// ─── Artist Resumes ───────────────────────────────────────────────────────────
/**
 * Returns all resumes for an artist from the artist_resumes table,
 * plus any legacy resume URLs stored in users.resumeFiles (JSON array).
 */
export async function getArtistResumes(artistUserId: number): Promise<{ id: string; title: string; fileUrl: string; source: "library" | "profile" }[]> {
  const db = await getDb();
  if (!db) return [];

  // 1. From artist_resumes table
  const rows = await db.execute(
    `SELECT id, title, fileUrl FROM artist_resumes WHERE artistUserId = ${artistUserId} AND fileUrl IS NOT NULL ORDER BY createdAt DESC LIMIT 20`
  );
  const libraryResumes: { id: string; title: string; fileUrl: string; source: "library" | "profile" }[] =
    (rows[0] as unknown as any[]).map((r: any) => ({
      id: `lib-${r.id}`,
      title: r.title || "Resume",
      fileUrl: r.fileUrl,
      source: "library" as const,
    }));

  // 2. From users.resumeFiles (JSON array of {url, name} or plain strings)
  const userRows = await db.execute(
    `SELECT resumeFiles, resumes FROM users WHERE id = ${artistUserId} LIMIT 1`
  );
  const userRow = (userRows[0] as unknown as any[])[0];
  const profileResumes: { id: string; title: string; fileUrl: string; source: "library" | "profile" }[] = [];
  if (userRow?.resumeFiles) {
    try {
      const parsed = JSON.parse(userRow.resumeFiles);
      if (Array.isArray(parsed)) {
        parsed.forEach((item: any, i: number) => {
          const url = typeof item === "string" ? item : item?.url;
          const name = typeof item === "object" ? (item?.name || item?.title || `Resume ${i + 1}`) : `Resume ${i + 1}`;
          if (url) profileResumes.push({ id: `profile-${i}`, title: name, fileUrl: url, source: "profile" });
        });
      }
    } catch {}
  }
  // Also check legacy resumes field
  if (userRow?.resumes) {
    try {
      const parsed = JSON.parse(userRow.resumes);
      if (Array.isArray(parsed)) {
        parsed.forEach((url: string, i: number) => {
          if (url && !profileResumes.some((r: any) => r.fileUrl === url)) {
            profileResumes.push({ id: `legacy-${i}`, title: `Resume ${i + 1}`, fileUrl: url, source: "profile" });
          }
        });
      }
    } catch {}
  }

  // Deduplicate by fileUrl, library takes precedence
  const seen = new Set<string>();
  const all = [...libraryResumes, ...profileResumes].filter(r => {
    if (seen.has(r.fileUrl)) return false;
    seen.add(r.fileUrl);
    return true;
  });
  return all;
}

/**
 * Deletes a single resume from the artist_resumes table (the "library"
 * source only — legacy profile-JSON resumes are not deletable via this fn).
 * Scoped to the owning artist so one artist can't delete another's resume.
 */
export async function deleteArtistResume(artistUserId: number, resumeId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  await db
    .delete(artistResumes)
    .where(and(eq(artistResumes.id, resumeId), eq(artistResumes.artistUserId, artistUserId)));
  return true;
}

// ─── Apply to Job ─────────────────────────────────────────────────────────────
/**
 * Creates an interested_artists record (i.e. a job application).
 * Returns the new record's ID.
 */
export async function applyToJob(params: {
  jobId: number;
  artistUserId: number;
  message?: string;
  resumeLink?: string;
  artistHourlyRate?: number;
  artistFlatRate?: number;
  isHourlyRate?: boolean;
  startDate?: Date;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  // Check for duplicate application
  const existing = await db.execute(
    `SELECT id FROM interested_artists WHERE jobId = ${params.jobId} AND artistUserId = ${params.artistUserId} LIMIT 1`
  );
  if ((existing[0] as unknown as any[]).length > 0) {
    throw new Error("You have already applied to this job.");
  }

  // Fetch job to get client info
  const jobRows = await db.execute(
    `SELECT clientUserId FROM jobs WHERE id = ${params.jobId} LIMIT 1`
  );
  const jobRow = (jobRows[0] as unknown as any[])[0];
  const clientUserId = jobRow?.clientUserId ?? null;

  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  const message = params.message ? params.message.replace(/'/g, "''") : null;
  const resumeLink = params.resumeLink ? params.resumeLink.replace(/'/g, "''") : null;
  const startDate = params.startDate ? params.startDate.toISOString().slice(0, 19).replace("T", " ") : null;

  const result = await db.execute(`
    INSERT INTO interested_artists
      (jobId, artistUserId, clientUserId, status, message, resumeLink,
       artistHourlyRate, artistFlatRate, isHourlyRate, startDate, createdAt, updatedAt)
    VALUES
      (${params.jobId}, ${params.artistUserId}, ${clientUserId ?? "NULL"}, 'Interested',
       ${message ? `'${message}'` : "NULL"},
       ${resumeLink ? `'${resumeLink}'` : "NULL"},
       ${params.artistHourlyRate != null ? params.artistHourlyRate : "NULL"},
       ${params.artistFlatRate != null ? params.artistFlatRate : "NULL"},
       ${params.isHourlyRate !== false ? 1 : 0},
       ${startDate ? `'${startDate}'` : "NULL"},
       '${now}', '${now}')
  `);
  return (result[0] as any).insertId;
}

// ─── Artist Subscription Helpers ─────────────────────────────────────────────

/** Save artist Stripe customer ID */
export async function saveArtistStripeCustomerId(userId: number, stripeCustomerId: string): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(users).set({ stripeCustomerId }).where(eq(users.id, userId));
}

/** Save artist PRO subscription ID and mark artswrkPro = true */
export async function saveArtistProSubscription(userId: number, subscriptionId: string, priceId?: string | null): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await assertPlanTierCompatibleWithUserRole(userId, "artist_pro");
  await db.update(users).set({
    artswrkPro: true, artistStripeProductId: subscriptionId,
    planTier: "artist_pro", stripeSubscriptionId: subscriptionId,
    ...(priceId ? { stripePriceId: priceId } : {}),
  }).where(eq(users.id, userId));
}

/** Cancel artist PRO subscription (mark artswrkPro = false) */
export async function cancelArtistProSubscription(userId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await assertPlanTierCompatibleWithUserRole(userId, "artist_free");
  await db.update(users).set({
    artswrkPro: false, artistStripeProductId: null,
    planTier: "artist_free", stripeSubscriptionId: null, stripePriceId: null,
  }).where(eq(users.id, userId));
}

/** Get artist subscription fields for plan management */
export async function getArtistSubscriptionInfo(userId: number): Promise<{
  artswrkPro: boolean;
  artswrkBasic: boolean;
  stripeCustomerId: string | null;
  artistStripeProductId: string | null;
} | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      stripeCustomerId: users.stripeCustomerId,
      artistStripeProductId: users.artistStripeProductId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!rows[0]) return null;
  return {
    artswrkPro: rows[0].artswrkPro ?? false,
    artswrkBasic: rows[0].artswrkBasic ?? false,
    stripeCustomerId: rows[0].stripeCustomerId,
    artistStripeProductId: rows[0].artistStripeProductId,
  };
}

/** Save artist Basic subscription ID and mark artswrkBasic = true */
export async function saveArtistBasicSubscription(userId: number, subscriptionId: string, priceId?: string | null): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await assertPlanTierCompatibleWithUserRole(userId, "artist_basic");
  await db.update(users).set({
    artswrkBasic: true, artistStripeProductId: subscriptionId,
    planTier: "artist_basic", stripeSubscriptionId: subscriptionId,
    ...(priceId ? { stripePriceId: priceId } : {}),
  }).where(eq(users.id, userId));
}

// ── Enterprise Billing ────────────────────────────────────────────────────────

/** Set the enterprise plan type for a user (admin action) */
export async function setEnterprisePlan(
  userId: number,
  plan: "on_demand" | "subscriber" | null,
  interval?: "month" | "year" | null
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const updates: Record<string, any> = { enterprisePlan: plan };
  // Clear interval when plan is not subscriber; set it when provided
  if (plan !== "subscriber") {
    updates.enterpriseSubInterval = null;
  } else if (interval !== undefined) {
    updates.enterpriseSubInterval = interval;
  }
  // planTier is what checkoutJobUnlock/checkoutSubscription/getJobApplicants
  // actually gate on — this function previously only touched the legacy
  // enterprisePlan column, leaving planTier stale. An admin manually setting
  // someone to "Subscriber" here now correctly grants unlimited candidate
  // access via planTier. An admin-comped subscriber (no real Stripe
  // subscription) can also confirm bookings: confirmApplicant's own bypass
  // still wants an enterpriseStripeSubscriptionId, but it falls through to
  // isJobUnlocked, which now treats the subscription planTier as unlocked.
  updates.planTier = plan === "subscriber" ? "enterprise_subscription" : "enterprise_on_demand";
  await db.update(users).set(updates).where(eq(users.id, userId));
}

/** Save enterprise Stripe customer ID */
export async function saveEnterpriseStripeCustomerId(userId: number, customerId: string): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(users).set({ enterpriseStripeCustomerId: customerId }).where(eq(users.id, userId));
}

/** Save enterprise subscription ID after successful checkout */
export async function saveEnterpriseSubscription(userId: number, subscriptionId: string, interval?: "month" | "year", priceId?: string | null): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(users).set({
    enterpriseStripeSubscriptionId: subscriptionId,
    enterprisePlan: "subscriber",
    ...(interval ? { enterpriseSubInterval: interval } : {}),
    planTier: "enterprise_subscription", stripeSubscriptionId: subscriptionId,
    ...(priceId ? { stripePriceId: priceId } : {}),
  }).where(eq(users.id, userId));
}

/** Cancel enterprise subscription (clear subscription ID) */
export async function cancelEnterpriseSubscription(userId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.update(users).set({
    enterpriseStripeSubscriptionId: null,
    planTier: "enterprise_on_demand", stripeSubscriptionId: null, stripePriceId: null,
  }).where(eq(users.id, userId));
}

/** Get enterprise billing fields for a user */
export async function getEnterpriseBillingInfo(userId: number): Promise<{
  enterprisePlan: "on_demand" | "subscriber" | null;
  enterpriseSubInterval: "month" | "year" | null;
  enterpriseStripeCustomerId: string | null;
  enterpriseStripeSubscriptionId: string | null;
} | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({
      enterprisePlan: users.enterprisePlan,
      enterpriseSubInterval: users.enterpriseSubInterval,
      enterpriseStripeCustomerId: users.enterpriseStripeCustomerId,
      enterpriseStripeSubscriptionId: users.enterpriseStripeSubscriptionId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!rows[0]) return null;
  return {
    enterprisePlan: rows[0].enterprisePlan ?? null,
    enterpriseSubInterval: rows[0].enterpriseSubInterval ?? null,
    enterpriseStripeCustomerId: rows[0].enterpriseStripeCustomerId ?? null,
    enterpriseStripeSubscriptionId: rows[0].enterpriseStripeSubscriptionId ?? null,
  };
}

/** Record an on-demand job unlock after successful Stripe payment */
export async function recordEnterpriseJobUnlock(unlock: InsertEnterpriseJobUnlock): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  // Both the webhook and the client-side verify fallback call this for the
  // same checkout session — without this guard, a normal double-fire (both
  // paths succeeding, which is the common case, not an error case) inserts
  // two unlock rows for one real unlock charge, double-counting revenue.
  // Mirrors the same guard already in createClientJobUnlock.
  const existing = await db
    .select({ id: enterpriseJobUnlocks.id })
    .from(enterpriseJobUnlocks)
    .where(and(eq(enterpriseJobUnlocks.clientUserId, unlock.clientUserId), eq(enterpriseJobUnlocks.jobId, unlock.jobId)))
    .limit(1);
  if (existing.length > 0) return;
  await db.insert(enterpriseJobUnlocks).values(unlock);
}

/** Get all unlocked job IDs for an enterprise client */
export async function getUnlockedJobIds(clientUserId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ jobId: enterpriseJobUnlocks.jobId })
    .from(enterpriseJobUnlocks)
    .where(eq(enterpriseJobUnlocks.clientUserId, clientUserId));
  return rows.map(r => r.jobId);
}

/** Check if a specific job is unlocked for a client */
export async function isJobUnlocked(clientUserId: number, jobId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;

  // A subscription is unlimited access — it must not require a per-job unlock
  // row. Without this, every enterprise SUBSCRIBER saw all of their premium
  // jobs locked and was told to "unlock or subscribe" despite already paying,
  // because this only ever consulted the per-job table. Mirrors the same
  // planTier check isClientJobUnlocked has always made.
  const userRows = await db.execute(
    `SELECT planTier, role FROM users WHERE id = ${clientUserId} LIMIT 1`
  );
  const user = (userRows[0] as unknown as any[])[0];
  if (user?.role === "admin") return true;
  if (user?.planTier === "enterprise_subscription" || user?.planTier === "client_premium") return true;

  const rows = await db
    .select({ id: enterpriseJobUnlocks.id })
    .from(enterpriseJobUnlocks)
    .where(and(
      eq(enterpriseJobUnlocks.clientUserId, clientUserId),
      eq(enterpriseJobUnlocks.jobId, jobId)
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * Resolve a master_service_type DB id (integer) to its human-readable name.
 * Returns the id as a string fallback if not found.
 */
export async function getMasterServiceTypeName(id: number | null | undefined): Promise<string> {
  if (!id) return "Dance Teacher";
  const db = await getDb();
  if (!db) return String(id);
  const rows = await db
    .select({ name: masterServiceTypes.name })
    .from(masterServiceTypes)
    .where(eq(masterServiceTypes.id, id))
    .limit(1);
  return rows[0]?.name ?? String(id);
}

/**
 * Return benefits filtered by audience type.
 * audienceType: "Artist" | "Client" — matches records whose audienceTypes JSON array
 * contains the given value.
 */
export async function getBenefits(audienceType: "Artist" | "Client") {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(benefits).orderBy(asc(benefits.companyName));
  // Filter in JS since audienceTypes is stored as a JSON string
  return rows.filter((b) => {
    try {
      const types: string[] = JSON.parse(b.audienceTypes ?? "[]");
      return types.includes(audienceType);
    } catch {
      return false;
    }
  });
}

/** Admin: paginated, searchable list of all benefits (no audience filtering). */
export async function getBenefitsAdminList({
  limit = 50,
  offset = 0,
  search,
}: {
  limit?: number;
  offset?: number;
  search?: string;
}) {
  const db = await getDb();
  if (!db) return { benefits: [], total: 0 };

  const conditions = search
    ? [or(
        like(benefits.companyName, `%${search}%`),
        like(benefits.discountOffering, `%${search}%`),
      )!]
    : [];
  const where = conditions.length ? and(...conditions) : undefined;

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(benefits)
    .where(where);

  const rows = await db
    .select()
    .from(benefits)
    .where(where)
    .orderBy(asc(benefits.companyName))
    .limit(limit)
    .offset(offset);

  return { benefits: rows, total: Number(countRow?.count ?? 0) };
}

export async function getBenefitById(id: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(benefits).where(eq(benefits.id, id)).limit(1);
  return rows[0] ?? null;
}

export interface AdminBenefitInput {
  companyName: string;
  logoUrl?: string | null;
  url?: string | null;
  businessDescription?: string | null;
  discountOffering?: string | null;
  howToRedeem?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  audienceTypes?: string[];
  businessTypes?: string[];
  artistTypes?: string[];
  categories?: string[];
}

function toJsonArrayOrNull(arr?: string[]): string | null {
  return arr && arr.length ? JSON.stringify(arr) : null;
}

export async function createBenefit(input: AdminBenefitInput): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const result = await db.insert(benefits).values({
    companyName: input.companyName,
    logoUrl: input.logoUrl || null,
    url: input.url || null,
    businessDescription: input.businessDescription || null,
    discountOffering: input.discountOffering || null,
    howToRedeem: input.howToRedeem || null,
    contactName: input.contactName || null,
    contactEmail: input.contactEmail || null,
    audienceTypes: toJsonArrayOrNull(input.audienceTypes),
    businessTypes: toJsonArrayOrNull(input.businessTypes),
    artistTypes: toJsonArrayOrNull(input.artistTypes),
    categories: toJsonArrayOrNull(input.categories),
  });
  return result[0].insertId as number;
}

export async function updateBenefit(id: number, input: AdminBenefitInput): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(benefits).set({
    companyName: input.companyName,
    logoUrl: input.logoUrl || null,
    url: input.url || null,
    businessDescription: input.businessDescription || null,
    discountOffering: input.discountOffering || null,
    howToRedeem: input.howToRedeem || null,
    contactName: input.contactName || null,
    contactEmail: input.contactEmail || null,
    audienceTypes: toJsonArrayOrNull(input.audienceTypes),
    businessTypes: toJsonArrayOrNull(input.businessTypes),
    artistTypes: toJsonArrayOrNull(input.artistTypes),
    categories: toJsonArrayOrNull(input.categories),
  }).where(eq(benefits.id, id));
}

export async function deleteBenefit(id: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.delete(benefits).where(eq(benefits.id, id));
}

/**
 * Get an existing conversation between a client and artist, or create one.
 */
export async function getOrCreateConversation(clientUserId: number, artistUserId: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  // Try to find existing
  const existing = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.clientUserId, clientUserId), eq(conversations.artistUserId, artistUserId)))
    .limit(1);
  if (existing[0]) return existing[0];
  // Create new
  const result = await db.insert(conversations).values({
    clientUserId,
    artistUserId,
    lastMessageDate: new Date(),
    unreadCount: 0,
  });
  const newId = result[0].insertId as number;
  if (newId) {
    const created = await db.select().from(conversations).where(eq(conversations.id, newId)).limit(1);
    if (created[0]) return created[0];
  }
  // Fallback: re-query by clientUserId + artistUserId (handles race conditions or insertId issues)
  const refetch = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.clientUserId, clientUserId), eq(conversations.artistUserId, artistUserId)))
    .limit(1);
  if (!refetch[0]) throw new Error("Failed to create or find conversation");
  return refetch[0];
}

/**
 * Insert a new message into a conversation, and update the conversation's lastMessageDate / unreadCount.
 */
export async function sendMessageToConversation({
  conversationId,
  senderUserId,
  content,
}: {
  conversationId: number;
  senderUserId: number;
  content: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  // unreadCount belongs to whoever didn't send last. A second message in a row
  // adds to it; a reply starts a fresh count for the other side.
  const sameSender = (await lastSenders([conversationId])).get(conversationId) === senderUserId;
  const result = await db.insert(messages).values({
    conversationId,
    senderUserId,
    content,
    isSystem: false,
  });
  const newId = result[0].insertId as number;
  // Update conversation timestamp + unreadCount
  await db
    .update(conversations)
    .set({ lastMessageDate: new Date(), unreadCount: sameSender ? sql`COALESCE(unreadCount, 0) + 1` : 1 })
    .where(eq(conversations.id, conversationId));
  const newMsg = await db.select().from(messages).where(eq(messages.id, newId)).limit(1);
  return newMsg[0];
}

// ─── Client Job Unlock Helpers ────────────────────────────────────────────────

/**
 * Check if a client has unlocked a specific job (either via per-job payment or active subscription).
 * Active subscribers are unlocked on every job — gated on clientPremium (the flag the revocation
 * webhook actually maintains), not raw clientSubscriptionId presence. A canceled subscription from
 * before the revocation webhook existed can leave clientSubscriptionId set with clientPremium already
 * false; trusting the ID alone would leave that client unlocked forever.
 */
export async function isClientJobUnlocked(clientUserId: number, jobId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const userRows = await db.execute(
    `SELECT planTier, role FROM users WHERE id = ${clientUserId} LIMIT 1`
  );
  const user = (userRows[0] as unknown as any[])[0];
  if (user?.role === "admin") return true;
  if (user?.planTier === "client_premium" || user?.planTier === "enterprise_subscription") return true;
  // Check per-job unlock
  const unlockRows = await db.execute(
    `SELECT id FROM client_job_unlocks WHERE clientUserId = ${clientUserId} AND jobId = ${jobId} LIMIT 1`
  );
  if ((unlockRows[0] as unknown as any[]).length > 0) return true;

  // Honour unlocks bought in Bubble. That history migrated onto jobs.unlocked
  // rather than into client_job_unlocks, and nothing read it — so clients who
  // had already paid (in Bubble) saw their own job locked again here.
  const legacyRows = await db.execute(
    `SELECT id FROM jobs WHERE id = ${jobId} AND clientUserId = ${clientUserId} AND unlocked = 1 LIMIT 1`
  );
  return (legacyRows[0] as unknown as any[]).length > 0;
}

/**
 * Whether a client is allowed to message a given artist.
 *
 * Subscribers (client_premium / enterprise_subscription) and admins can message
 * anyone. Everyone else — free AND on-demand — can only reply inside a
 * conversation that already exists with that artist. Notably an unlocked job no
 * longer grants this: on-demand clients pay per job for applicant access, and
 * messaging is a subscriber feature, so unlocking must not also buy outbound
 * contact. An artist who messages a client first still opens a thread the
 * client can answer.
 */
export async function canClientMessageArtist(clientUserId: number, artistUserId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const user = await getUserById(clientUserId);
  if (!user) return false;
  const u = user as any;
  if (user.role === "admin" || u.planTier === "client_premium" || u.planTier === "enterprise_subscription") return true;

  // An existing thread is the only other way in — never revoke a conversation
  // that's already underway.
  const convoRows = await db.execute(
    `SELECT id FROM conversations WHERE clientUserId = ${clientUserId} AND artistUserId = ${artistUserId} LIMIT 1`
  );
  return ((convoRows[0] as unknown as any[]) ?? []).length > 0;
}

/**
 * Whether an artist is allowed to start a NEW conversation with a given
 * client. Free artists can't message anyone; Basic artists can only message
 * a client whose job they've actually applied to (regular or PRO); PRO
 * artists can message anyone. Existing conversations are never revoked by
 * this check (only gates starting new ones) — mirrors canClientMessageArtist.
 */
export async function canArtistMessageClient(artistUserId: number, clientUserId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const artist = await getUserById(artistUserId);
  if (!artist) return false;
  const a = artist as any;
  if (artist.role === "admin" || a.planTier === "artist_pro") return true;
  if (a.planTier !== "artist_basic") return false;

  const jobRows = await db.execute(
    `SELECT 1 FROM interested_artists ia INNER JOIN jobs j ON j.id = ia.jobId WHERE ia.artistUserId = ${artistUserId} AND j.clientUserId = ${clientUserId} LIMIT 1`
  );
  if ((jobRows[0] as unknown as any[]).length > 0) return true;

  const premiumJobRows = await db.execute(
    `SELECT 1 FROM premium_job_interested_artists pia INNER JOIN premium_jobs pj ON pj.id = pia.premiumJobId WHERE pia.artistUserId = ${artistUserId} AND pj.createdByUserId = ${clientUserId} LIMIT 1`
  );
  return (premiumJobRows[0] as unknown as any[]).length > 0;
}

/**
 * Record a per-job unlock after successful Stripe payment.
 */
export async function createClientJobUnlock(data: {
  clientUserId: number;
  jobId: number;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  amountCents?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const { clientJobUnlocks } = await import("../drizzle/schema");
  // Avoid duplicates
  const existing = await db.execute(
    `SELECT id FROM client_job_unlocks WHERE clientUserId = ${data.clientUserId} AND jobId = ${data.jobId} LIMIT 1`
  );
  if ((existing[0] as unknown as any[]).length > 0) return;
  await db.insert(clientJobUnlocks).values({
    clientUserId: data.clientUserId,
    jobId: data.jobId,
    stripeSessionId: data.stripeSessionId,
    stripePaymentIntentId: data.stripePaymentIntentId,
    amountCents: data.amountCents ?? 4000,
  });
}

/**
 * Get all job IDs unlocked by a client (per-job unlocks only, not subscription).
 */
export async function getClientUnlockedJobIds(clientUserId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT jobId FROM client_job_unlocks WHERE clientUserId = ${clientUserId}`
  );
  return (rows[0] as unknown as any[]).map((r: any) => r.jobId);
}

/**
 * Get full applicant details for a single interested artist record (for drill-down view).
 */
export async function getApplicantDetail(interestedArtistId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.execute(
    `SELECT ia.id, ia.status, ia.createdAt, ia.bubbleCreatedAt, ia.converted,
       ia.artistHourlyRate, ia.clientHourlyRate, ia.artistFlatRate, ia.clientFlatRate,
       ia.totalHours, ia.isHourlyRate, ia.message, ia.resumeLink,
       ${utcIsoSql('ia.startDate')} AS startDate, ${utcIsoSql('ia.endDate')} AS endDate,
       ia.jobId,
       u.id AS artistId, u.firstName AS artistFirstName, u.lastName AS artistLastName,
       u.name AS artistName, u.email AS artistEmail, u.profilePicture AS artistProfilePicture,
       u.location AS artistLocation, u.artswrkPro, u.artswrkBasic, u.slug AS artistSlug,
       u.artistDisciplines, u.artistServices, u.bio AS artistBio,
       u.website AS artistWebsite, u.instagram AS artistInstagram, u.portfolio AS artistPortfolio,
       u.bookingCount, u.ratingScore, u.reviewCount, u.tagline AS artistTagline,
       u.credits AS artistCredits, u.mediaPhotos, u.resumeFiles, u.workTypes,
       u.optionAvailability, u.pronouns
     FROM interested_artists ia
     LEFT JOIN users u ON ia.artistUserId = u.id
     WHERE ia.id = ${interestedArtistId}
     LIMIT 1`
  );
  const result = (rows[0] as unknown as any[])[0];
  return result ?? null;
}

/**
 * Get full applicant list for a job with artist details (for client/enterprise job detail view).
 */
export async function getJobApplicantsWithDetails(jobId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(
    `SELECT ia.id, ia.status, ia.createdAt, ia.bubbleCreatedAt, ia.converted,
       ia.artistHourlyRate, ia.clientHourlyRate, ia.artistFlatRate, ia.clientFlatRate,
       ia.totalHours, ia.isHourlyRate, ia.message, ia.resumeLink,
       u.id AS artistId, u.firstName AS artistFirstName, u.lastName AS artistLastName,
       u.name AS artistName, u.email AS artistEmail, u.profilePicture AS artistProfilePicture,
       u.location AS artistLocation, u.artswrkPro, u.artswrkBasic, u.slug AS artistSlug,
       u.artistDisciplines, u.bio AS artistBio,
       u.bookingCount, u.ratingScore, u.tagline AS artistTagline, u.workTypes,
       u.optionAvailability
     FROM interested_artists ia
     LEFT JOIN users u ON ia.artistUserId = u.id
     WHERE ia.jobId = ${jobId}
     ORDER BY COALESCE(ia.bubbleCreatedAt, ia.createdAt) DESC`
  );
  return (rows[0] as unknown as any[]);
}

/**
 * Bulk lookup users by a list of email addresses.
 * Returns a map of email (lowercase) → partial user record.
 * Used by the Leads Dashboard to cross-reference Brevo contacts with Artswrk users.
 */
export async function getUsersByEmails(emails: string[]): Promise<Map<string, {
  id: number;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  name: string | null;
  userRole: "Client" | "Artist" | null;
  role: "user" | "admin";
  profilePicture: string | null;
  createdAt: Date;
  lastSignedIn: Date;
  clientCompanyName: string | null;
  optionAvailability: string | null;
}>> {
  const db = await getDb();
  const result = new Map<string, any>();
  if (!db || emails.length === 0) return result;

  const batchSize = 500;
  for (let i = 0; i < emails.length; i += batchSize) {
    const batch = emails.slice(i, i + batchSize).map((e) => e.toLowerCase());
    const rows = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        name: users.name,
        userRole: users.userRole,
        role: users.role,
        profilePicture: users.profilePicture,
        createdAt: users.createdAt,
        lastSignedIn: users.lastSignedIn,
        clientCompanyName: users.clientCompanyName,
        optionAvailability: users.optionAvailability,
      })
      .from(users)
      .where(inArray(users.email, batch));

    for (const row of rows) {
      if (row.email) result.set(row.email.toLowerCase(), row);
    }
  }
  return result;
}

/** Create a new client company for a user */
/** Company names that differ only in case, spacing or apostrophe style are the same company. */
export function normalizeCompanyName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[‘’‛′`´]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export async function createClientCompany(data: {
  ownerUserId: number;
  name: string;
  logo?: string | null;
  locationAddress?: string | null;
  /** Structured Google Places data resolved from locationAddress. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  website?: string | null;
  description?: string | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  // Reuse the owner's existing company when the name matches ignoring case,
  // spacing and curly vs straight apostrophes. Posting a job calls this every
  // time, and the unique index only blocks exact-byte matches, so each post
  // was adding another "That's Entertainment". Only fills in details the
  // existing company is missing — never overwrites what's already there.
  const wanted = normalizeCompanyName(data.name);
  const owned = await db
    .select()
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, data.ownerUserId));
  const match = owned.find((c) => normalizeCompanyName(c.name ?? "") === wanted);
  if (match) {
    const fill: Record<string, unknown> = {};
    const fillable = ["logo", "locationAddress", "locationLat", "locationLng", "locationCity",
      "locationState", "locationPlaceId", "website", "description"] as const;
    for (const key of fillable) {
      const incoming = data[key];
      if (incoming != null && incoming !== "" && (match[key] == null || match[key] === "")) fill[key] = incoming;
    }
    if (Object.keys(fill).length) {
      await db.update(clientCompanies).set(fill as any).where(eq(clientCompanies.id, match.id));
    }
    return match.id;
  }

  // Use raw SQL for upsert to prevent duplicates (unique index on ownerUserId+name)
  // Use Drizzle's insert with onDuplicateKeyUpdate
  const result = await db.insert(clientCompanies).values({
    ownerUserId: data.ownerUserId,
    name: data.name,
    logo: data.logo ?? null,
    locationAddress: data.locationAddress ?? null,
    locationLat: data.locationLat ?? null,
    locationLng: data.locationLng ?? null,
    locationCity: data.locationCity ?? null,
    locationState: data.locationState ?? null,
    locationPlaceId: data.locationPlaceId ?? null,
    website: data.website ?? null,
    description: data.description ?? null,
  }).onDuplicateKeyUpdate({
    set: {
      logo: data.logo ?? null,
      locationAddress: data.locationAddress ?? null,
      locationLat: data.locationLat ?? null,
      locationLng: data.locationLng ?? null,
      locationCity: data.locationCity ?? null,
      locationState: data.locationState ?? null,
      locationPlaceId: data.locationPlaceId ?? null,
      website: data.website ?? null,
      description: data.description ?? null,
    }
  });
  // @ts-ignore
  const insertId = result[0].insertId as number;
  if (insertId) return insertId;
  // If duplicate was hit, fetch the existing row's id
  const existing = await db.select({ id: clientCompanies.id })
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, data.ownerUserId))
    .limit(1);
  return existing[0]?.id ?? 0;
}

// ─── Confirmation & Reimbursement Helpers ─────────────────────────────────────

/**
 * Create a booking from an interested artist (confirm the artist for a job).
 * Sets bookingStatus = "Confirmed", paymentStatus = "Unpaid".
 */
export async function createBookingFromApplicant(data: {
  jobId: number;
  interestedArtistId: number;
  clientUserId: number;
  artistUserId: number;
  paymentMethod: "artswrk" | "direct";
  rateType?: "hourly" | "flat" | null;
  hourlyRate?: number | null;
  flatRate?: number | null;
  artistRate?: number | null;
  clientRate?: number | null;
  startDate?: Date | null;
  endDate?: Date | null;
  locationAddress?: string | null;
  /** Structured Google Places data resolved from locationAddress. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  description?: string | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(bookings).values({
    jobId: data.jobId,
    interestedArtistId: data.interestedArtistId,
    clientUserId: data.clientUserId,
    artistUserId: data.artistUserId,
    bookingStatus: "Confirmed",
    paymentStatus: "Unpaid",
    paymentMethod: data.paymentMethod,
    rateType: data.rateType ?? null,
    hourlyRate: data.hourlyRate ?? null,
    flatRate: data.flatRate ?? null,
    artistRate: data.artistRate ?? null,
    clientRate: data.clientRate ?? null,
    startDate: data.startDate ?? null,
    endDate: data.endDate ?? null,
    locationAddress: data.locationAddress ?? null,
    locationLat: data.locationLat ?? null,
    locationLng: data.locationLng ?? null,
    locationCity: data.locationCity ?? null,
    locationState: data.locationState ?? null,
    locationPlaceId: data.locationPlaceId ?? null,
    description: data.description ?? null,
    externalPayment: data.paymentMethod === "direct",
  });
  // @ts-ignore
  return result[0].insertId as number;
}

/**
 * Get all confirmed bookings for a job (for the client's "Confirmed Artists" tab).
 */
export async function getConfirmedBookingsForJob(jobId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: bookings.id,
      jobId: bookings.jobId,
      interestedArtistId: bookings.interestedArtistId,
      clientUserId: bookings.clientUserId,
      artistUserId: bookings.artistUserId,
      bookingStatus: bookings.bookingStatus,
      paymentStatus: bookings.paymentStatus,
      paymentMethod: bookings.paymentMethod,
      artistRate: bookings.artistRate,
      clientRate: bookings.clientRate,
      startDate: bookings.startDate,
      endDate: bookings.endDate,
      directPayConfirmedAt: bookings.directPayConfirmedAt,
      artswrkInvoiceSubmittedAt: bookings.artswrkInvoiceSubmittedAt,
      createdAt: bookings.createdAt,
      artistFirstName: users.firstName,
      artistLastName: users.lastName,
      artistName: users.name,
      artistPhoto: users.profilePicture,
      artistEmail: users.email,
    })
    .from(bookings)
    .leftJoin(users, eq(bookings.artistUserId, users.id))
    .where(and(eq(bookings.jobId, jobId), eq(bookings.bookingStatus, "Confirmed"), eq(bookings.deleted, false)))
    .orderBy(desc(bookings.createdAt));
  return rows;
}

/**
 * Get all bookings for an artist (for the artist's "Confirmations" tab).
 */
export async function getArtistConfirmedBookings(artistUserId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: bookings.id,
      jobId: bookings.jobId,
      bookingStatus: bookings.bookingStatus,
      paymentStatus: bookings.paymentStatus,
      paymentMethod: bookings.paymentMethod,
      artistRate: bookings.artistRate,
      clientRate: bookings.clientRate,
      rateType: bookings.rateType,
      hourlyRate: bookings.hourlyRate,
      flatRate: bookings.flatRate,
      // The self-serve panel needs these to show an open rate proposal.
      proposedHourlyRate: bookings.proposedHourlyRate,
      proposedFlatRate: bookings.proposedFlatRate,
      proposedRateBy: bookings.proposedRateBy,
      proposedRateAt: bookings.proposedRateAt,
      proposedRateReason: bookings.proposedRateReason,
      invoicePaidAt: bookings.invoicePaidAt,
      recurringSeriesId: bookings.recurringSeriesId,
      hours: bookings.hours,
      startDate: bookings.startDate,
      endDate: bookings.endDate,
      directPayConfirmedAt: bookings.directPayConfirmedAt,
      artswrkInvoiceSubmittedAt: bookings.artswrkInvoiceSubmittedAt,
      createdAt: bookings.createdAt,
      // The booking's own description — the only details a booking created
      // without a job (e.g. itemized hourly work) has.
      description: bookings.description,
      jobDescription: jobs.description,
      jobLocation: jobs.locationAddress,
      jobServiceType: jobs.masterServiceTypeId,
      jobStartDate: jobs.startDate,
      totalArtistRate: bookings.totalArtistRate,
      clientName: users.name,
      clientFirstName: users.firstName,
      clientCompanyName: users.clientCompanyName,
      clientPhoto: users.profilePicture,
    })
    .from(bookings)
    .leftJoin(jobs, eq(bookings.jobId, jobs.id))
    .leftJoin(users, eq(bookings.clientUserId, users.id))
    .where(and(eq(bookings.artistUserId, artistUserId), eq(bookings.deleted, false)))
    .orderBy(desc(sql`COALESCE(${bookings.startDate}, ${jobs.startDate}, ${bookings.createdAt})`));
  return rows;
}

/**
 * Wallet stats + recent transactions for the artist's Wallet page.
 */
export async function getArtistWalletData(artistUserId: number) {
  const db = await getDb();
  if (!db) return { totalEarned: 0, totalReimbursements: 0, transactions: [] };

  const paid = await db
    .select({
      id: bookings.id,
      startDate: bookings.startDate,
      createdAt: bookings.createdAt,
      artistRate: bookings.artistRate,
      totalArtistRate: bookings.totalArtistRate,
      clientName: users.name,
      clientCompanyName: users.clientCompanyName,
    })
    .from(bookings)
    .leftJoin(users, eq(bookings.clientUserId, users.id))
    .where(and(
      eq(bookings.artistUserId, artistUserId),
      eq(bookings.paymentStatus, "Paid"),
      eq(bookings.deleted, false),
    ))
    .orderBy(desc(bookings.startDate));

  const totalEarned = paid.reduce((s, b) => s + (b.totalArtistRate ?? b.artistRate ?? 0), 0);
  const totalReimbursements = paid.reduce((s, b) => s + Math.max(0, (b.totalArtistRate ?? 0) - (b.artistRate ?? 0)), 0);

  return {
    totalEarned,
    totalReimbursements,
    transactions: paid.map(b => ({
      id: b.id,
      clientName: b.clientCompanyName || b.clientName || "Client",
      date: b.startDate ?? b.createdAt,
      amount: b.totalArtistRate ?? b.artistRate ?? 0,
    })),
  };
}

/**
 * Returns the artist's connected Stripe Connect account ID (acct_...), used
 * for payouts. This comes from `artistStripeAccountId` — the field the Bubble
 * migration actually populates. A separate, never-written
 * `stripeConnectAccountId` column used to exist and be read here instead —
 * that was the bug behind "View Stripe Dashboard" always saying no account
 * was configured; the dead column was removed 2026-08-29.
 */
export async function getArtistStripeConnectAccount(artistUserId: number): Promise<string | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({ artistStripeAccountId: users.artistStripeAccountId })
    .from(users)
    .where(eq(users.id, artistUserId))
    .limit(1);
  return rows[0]?.artistStripeAccountId ?? null;
}

/** Saves the artist's connected Stripe account ID after completing Connect OAuth. */
export async function saveArtistStripeConnectAccount(artistUserId: number, accountId: string): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(users)
    .set({ artistStripeAccountId: accountId, artistStripeDateCreated: new Date() })
    .where(eq(users.id, artistUserId));
}

/**
 * Set or update the payment method for a booking (artist ownership required).
 */
export async function setBookingPaymentMethod(
  bookingId: number,
  artistUserId: number,
  method: "artswrk" | "direct"
) {
  const db = await getDb();
  if (!db) return false;
  await db
    .update(bookings)
    .set({ paymentMethod: method })
    .where(and(eq(bookings.id, bookingId), eq(bookings.artistUserId, artistUserId)));
  return true;
}

/**
 * Mark an artist's direct payment as confirmed.
 */
export async function confirmDirectPayment(bookingId: number, artistUserId: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  await db
    .update(bookings)
    .set({ directPayConfirmedAt: new Date(), paymentStatus: "Paid" })
    .where(and(eq(bookings.id, bookingId), eq(bookings.artistUserId, artistUserId)));
  return true;
}

/**
 * Mark an artist's Artswrk invoice as submitted.
 */
export async function markArtswrkInvoiceSubmitted(
  bookingId: number,
  artistUserId: number,
  opts?: {
    invoicePaymentToken?: string;
    invoiceStripeCheckoutUrl?: string;
    invoiceTotalCents?: number;
    hours?: number;
  }
): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  await db
    .update(bookings)
    .set({
      artswrkInvoiceSubmittedAt: new Date(),
      bookingStatus: "Pay Now",
      ...(opts?.hours !== undefined ? { hours: opts.hours } : {}),
      ...(opts?.invoicePaymentToken ? { invoicePaymentToken: opts.invoicePaymentToken } : {}),
      ...(opts?.invoiceStripeCheckoutUrl ? { invoiceStripeCheckoutUrl: opts.invoiceStripeCheckoutUrl } : {}),
      ...(opts?.invoiceTotalCents !== undefined ? { invoiceTotalCents: opts.invoiceTotalCents } : {}),
    })
    .where(and(eq(bookings.id, bookingId), eq(bookings.artistUserId, artistUserId)));
  return true;
}

/**
 * Get a booking by its invoice payment token (public, for studio payment page).
 * Includes hours + reimbursement total so the studio-facing review page can
 * show a full summary and let the studio adjust hours before approving.
 */
export async function getBookingByInvoiceToken(token: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select({
      id: bookings.id,
      jobId: bookings.jobId,
      clientUserId: bookings.clientUserId,
      artistUserId: bookings.artistUserId,
      paymentMethod: bookings.paymentMethod,
      artistRate: bookings.artistRate,
      hours: bookings.hours,
      rateType: bookings.rateType,
      hourlyRate: bookings.hourlyRate,
      flatRate: bookings.flatRate,
      manualArtistTotal: bookings.manualArtistTotal,
      manualClientTotal: bookings.manualClientTotal,
      recurringSeriesId: bookings.recurringSeriesId,
      invoicePaymentToken: bookings.invoicePaymentToken,
      invoiceStripeCheckoutUrl: bookings.invoiceStripeCheckoutUrl,
      invoiceTotalCents: bookings.invoiceTotalCents,
      invoicePaidAt: bookings.invoicePaidAt,
      artswrkInvoiceSubmittedAt: bookings.artswrkInvoiceSubmittedAt,
      bookingStatus: bookings.bookingStatus,
      paymentStatus: bookings.paymentStatus,
      startDate: bookings.startDate,
      // Shown on the invoice so the studio sees what they're paying for even
      // when there's no job behind the booking.
      description: bookings.description,
      jobDescription: jobs.description,
      jobLocation: jobs.locationAddress,
      artistName: users.name,
      artistFirstName: users.firstName,
      artistPhoto: users.profilePicture,
      // The REAL hourly/flat flag and per-unit rates, from the applicant record.
      // bookings has no such flag, so callers used to infer "hourly" from
      // `hours` being set — which is wrong for the 365 flat bookings that also
      // record hours, and drove the amount actually charged.
      isHourlyRate: interestedArtists.isHourlyRate,
      artistHourlyRate: interestedArtists.artistHourlyRate,
      artistFlatRate: interestedArtists.artistFlatRate,
    })
    .from(bookings)
    .leftJoin(jobs, eq(bookings.jobId, jobs.id))
    .leftJoin(users, eq(bookings.artistUserId, users.id))
    .leftJoin(interestedArtists, eq(bookings.interestedArtistId, interestedArtists.id))
    .where(and(eq(bookings.invoicePaymentToken, token), eq(bookings.deleted, false)))
    .limit(1);
  if (result.length === 0) return undefined;
  const booking = result[0];
  const reimbList = await getReimbursementsByBookingId(booking.id);
  const reimbursementsTotal = reimbList.reduce((s, r) => s + (r.value ?? 0), 0);
  return { ...booking, reimbursementsTotal };
}

/**
 * Approves a submitted invoice (studio reviewed, optionally adjusted hours,
 * clicked approve) — saves the now-created Stripe checkout link and the
 * server-recomputed total. Separate from markArtswrkInvoiceSubmitted since
 * that fires when the ARTIST submits; this fires when the STUDIO approves,
 * which is the point the checkout session (and therefore the payment link)
 * actually gets created — matching the old Bubble flow's "confirm creates
 * the payment link" step instead of creating it upfront.
 */
export async function approveArtswrkInvoice(
  bookingId: number,
  opts: { hours?: number; invoiceStripeCheckoutUrl: string; invoiceTotalCents: number }
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(bookings)
    .set({
      ...(opts.hours !== undefined ? { hours: opts.hours } : {}),
      invoiceStripeCheckoutUrl: opts.invoiceStripeCheckoutUrl,
      invoiceTotalCents: opts.invoiceTotalCents,
    })
    .where(eq(bookings.id, bookingId));
}

/**
 * Records the payments-table row + booking financial summary fields for a
 * completed Artswrk-invoice or period-invoice charge. Before this,
 * markInvoicePaid/markPeriodInvoicePaid only set bookings.invoicePaidAt —
 * nothing ever wrote to the `payments` table, so paid invoices never showed
 * up on either side's Payments/Transactions page (getArtistPayments and
 * getPaymentsByClientId both read `payments`; getWalletStatsByClientId's
 * totalPaidAmount reads it too). Idempotent on stripeChargeId — the webhook
 * and the verify-on-return fallback can both fire for the same session.
 */
export async function recordArtswrkPayment(params: {
  bookingId: number;
  clientUserId: number | null;
  stripeChargeId: string | null;
  stripePaymentIntentId: string;
  grossCents: number;
  applicationFeeCents: number;
  cardBrand: string | null;
  cardLast4: string | null;
  receiptUrl: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) return;

  const dedupeId = params.stripeChargeId ?? params.stripePaymentIntentId;
  const existing = await db
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.stripeId, dedupeId))
    .limit(1);
  if (existing.length > 0) return;

  const grossDollars = params.grossCents / 100;
  const feeDollars = params.applicationFeeCents / 100;
  const artistNetDollars = grossDollars - feeDollars;

  await db.insert(payments).values({
    bookingId: params.bookingId,
    clientUserId: params.clientUserId,
    stripeId: dedupeId,
    stripeStatus: "succeeded",
    status: "Success",
    stripeAmount: params.grossCents,
    stripeApplicationFeeAmount: params.applicationFeeCents,
    stripeCardBrand: params.cardBrand,
    stripeCardLast4: params.cardLast4,
    stripeReceiptUrl: params.receiptUrl,
    paymentDate: new Date(),
  });

  // Rate write-back is for one-time bookings, whose rate field IS the booking
  // total. On a weekly class booking the rate is per hour, so writing the gross
  // charge here destroys it: Kaylee's $50/hr became "$131/hr" after one week was
  // paid (2026-09-15), which also corrupted every future week's estimate.
  const [parent] = await db
    .select({ isAdminBooking: bookings.isAdminBooking, isRecurring: bookings.isRecurring, recurringSeriesId: bookings.recurringSeriesId })
    .from(bookings)
    .where(eq(bookings.id, params.bookingId))
    .limit(1);
  // Both old season rows and new per-date rows store a per-hour rate in
  // artistRate/clientRate. Replacing either with a paid total corrupts the
  // rate shown on future invoices and on the artist's dashboard.
  if (parent?.isAdminBooking && (parent.isRecurring || parent.recurringSeriesId)) {
    await db.update(bookings).set({
      totalClientRate: grossDollars,
      totalArtistRate: artistNetDollars,
      grossProfit: feeDollars,
    }).where(eq(bookings.id, params.bookingId));
    return;
  }

  await db
    .update(bookings)
    .set({
      clientRate: grossDollars,
      totalClientRate: grossDollars,
      totalArtistRate: artistNetDollars,
      grossProfit: feeDollars,
    })
    .where(eq(bookings.id, params.bookingId));
}

/**
 * Mark an invoice as paid (called from Stripe webhook).
 */
export async function markInvoicePaid(
  bookingId: number,
  stripePaymentIntentId: string
): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  await db
    .update(bookings)
    .set({
      invoicePaidAt: new Date(),
      invoiceStripePaymentIntentId: stripePaymentIntentId,
      paymentStatus: "Paid",
      // Paid means a one-off booking is done and settled — the same Completed +
      // Paid pair every Bubble booking ends on. "Confirmed" left paid bookings
      // looking open (McKell × Fancy Feet #1110001, paid 2026-09-16). A weekly
      // class booking keeps its status: it runs for months and is paid per week.
      bookingStatus: sql`CASE WHEN ${bookings.isRecurring} = 1 THEN ${bookings.bookingStatus} ELSE 'Completed' END`,
    })
    .where(eq(bookings.id, bookingId));
  return true;
}

/**
 * Get all reimbursements for a booking.
 */
export async function getReimbursementById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(reimbursements).where(eq(reimbursements.id, id)).limit(1);
  return rows[0];
}

/** Callers must check assertReimbursementRemovable first — this doesn't. */
export async function deleteReimbursement(id: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(reimbursements).where(eq(reimbursements.id, id));
}

export async function getReimbursementsByBookingId(bookingId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(reimbursements)
    .where(eq(reimbursements.bookingId, bookingId))
    .orderBy(desc(reimbursements.createdAt));
}

/**
 * Create a reimbursement record for an artist.
 */
export async function createReimbursement(data: {
  bookingId: number;
  artistUserId: number;
  value: number;
  note?: string | null;
  fileUrl?: string | null;
  expenseDate?: Date | null;
  /**
   * The week this expense belongs to, for a recurring booking. REQUIRED for
   * weekly classes: the weekly invoice reads expenses by bookingPeriodId, so an
   * expense saved without one is invisible to it and silently unpaid (Kaylee
   * DaCosta's $75 landed on the whole-booking invoice instead, 2026-09-15).
   */
  bookingPeriodId?: number | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const result = await db.insert(reimbursements).values({
    bookingId: data.bookingId,
    artistUserId: data.artistUserId,
    value: data.value,
    note: data.note ?? null,
    fileUrl: data.fileUrl ?? null,
    expenseDate: data.expenseDate ?? new Date(),
    ...(data.bookingPeriodId != null ? { bookingPeriodId: data.bookingPeriodId } : {}),
  } as any);
  // @ts-ignore
  return result[0].insertId as number;
}

/**
 * Check if a booking already exists for a given interested artist record.
 */
export async function getBookingByApplicantId(interestedArtistId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.interestedArtistId, interestedArtistId))
    .limit(1);
  return rows[0] ?? null;
}

// ─── Admin Bookings ───────────────────────────────────────────────────────────

/** Generate billing period date ranges from a booking's start/end and cadence. */
export function computeAdminPeriods(
  startDate: Date,
  endDate: Date,
  isRecurring: boolean,
  cadence?: string | null,
  /** "HH:mm" Eastern. Weekly classes: remind on each class day at this time. */
  reminderTime?: string | null,
): Array<{ start: Date; end: Date; notifyAt: Date }> {
  if (!isRecurring) {
    // One-time booking → single period: on the day at the reminder time if one
    // was given, otherwise 1 day after start.
    const notifyAt = reminderTime
      ? easternDateTimeToUtc(utcDateString(startDate), reminderTime)
      : new Date(new Date(startDate).setDate(new Date(startDate).getDate() + 1));
    return [{ start: startDate, end: endDate, notifyAt }];
  }

  const periods: Array<{ start: Date; end: Date; notifyAt: Date }> = [];
  let cursor = new Date(startDate);
  const end = new Date(endDate);

  const advanceByPeriod = (d: Date): Date => {
    const next = new Date(d);
    switch (cadence) {
      case "weekly":    next.setDate(next.getDate() + 7); break;
      case "biweekly":  next.setDate(next.getDate() + 14); break;
      case "quarterly": next.setMonth(next.getMonth() + 3); break;
      default:          next.setMonth(next.getMonth() + 1); break; // monthly
    }
    return next;
  };

  while (cursor < end) {
    const periodEnd = advanceByPeriod(cursor);
    const actualEnd = periodEnd > end ? end : periodEnd;
    // Weekly classes with a reminder time: remind on the class day itself (the
    // week's start date) at that Eastern time — each week is its own booking to
    // complete. Otherwise, the original behavior: the last day of the period.
    let notifyAt: Date;
    if (reminderTime && cadence === "weekly") {
      notifyAt = easternDateTimeToUtc(utcDateString(cursor), reminderTime);
    } else {
      notifyAt = new Date(actualEnd);
      notifyAt.setDate(notifyAt.getDate() - 1);
    }
    periods.push({ start: new Date(cursor), end: actualEnd, notifyAt });
    cursor = periodEnd;
    if (periods.length > 120) break; // safety cap
  }
  return periods;
}

/**
 * A weekly class, created as one ordinary booking per class date.
 *
 * Every date carries the same rate, hours and description, and each one behaves
 * exactly like a one-off booking: the artist completes it and submits hours on
 * the day, the studio gets a Pay Now button for that date. `recurringSeriesId`
 * links them so the dashboard can label them ("Weekly class · Mondays") and a
 * whole season can be re-rated or cancelled at once; it carries no status.
 *
 * Returns the first date's booking id, which is also the series id.
 */
async function createClassDateBookings(input: {
  artistUserId: number;
  clientUserId: number;
  artistRateDollars: number;
  clientRateDollars: number;
  startDate: Date;
  endDate: Date;
  isRecurring: boolean;
  recurringCadence?: string;
  locationAddress?: string | null;
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  description?: string;
  reminderTime?: string | null;
  hours?: number | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  const classDates = computeAdminPeriods(
    input.startDate, input.endDate, true, input.recurringCadence, input.reminderTime,
  );
  if (classDates.length === 0) throw new Error("That start and end date produce no class dates");

  // The class day itself, at the time class starts (the reminder time when the
  // admin gave one). Stored as a real instant so the day-of reminder and the
  // dashboard both read the date the studio means, in any timezone.
  const startOf = (d: { start: Date; notifyAt: Date }) => (input.reminderTime ? d.notifyAt : d.start);

  const row = (d: { start: Date; notifyAt: Date }, seriesId: number | null) => ({
    clientUserId: input.clientUserId,
    artistUserId: input.artistUserId,
    rateType: "hourly" as const,
    hourlyRate: input.artistRateDollars,
    flatRate: null,
    artistRate: input.artistRateDollars,
    clientRate: input.clientRateDollars,
    startDate: startOf(d),
    endDate: startOf(d),
    locationAddress: input.locationAddress ?? null,
    locationLat: input.locationLat ?? null,
    locationLng: input.locationLng ?? null,
    locationCity: input.locationCity ?? null,
    locationState: input.locationState ?? null,
    locationPlaceId: input.locationPlaceId ?? null,
    description: input.description ?? null,
    hours: input.hours ?? null,
    bookingStatus: "Confirmed",
    paymentStatus: "Unpaid",
    paymentMethod: "artswrk",
    isAdminBooking: true,
    // Each row IS a single date now — the season lives in recurringSeriesId.
    isRecurring: false,
    recurringCadence: input.recurringCadence ?? null,
    recurringSeriesId: seriesId,
  });

  // The first date's id names the series, so the rows can point at it.
  const [first] = await db.insert(bookings).values(row(classDates[0], null) as any);
  const seriesId = (first as any).insertId as number;
  await db.update(bookings).set({ recurringSeriesId: seriesId } as any).where(eq(bookings.id, seriesId));

  if (classDates.length > 1) {
    await db.insert(bookings).values(classDates.slice(1).map((d) => row(d, seriesId)) as any);
  }

  return seriesId;
}

/**
 * Create an admin booking (no job/applicant required).
 *
 * A one-off booking is a single row, as always. A weekly class is created as
 * ONE BOOKING PER CLASS DATE, all sharing a series id: each date carries its
 * own hours, invoice and Pay Now button, which is the flow studios already
 * know from one-off bookings. The older model — one booking spanning the
 * season with hidden billing periods — buried the two or three dates that
 * needed paying under a hundred that didn't, and left the booking reading
 * "Confirmed" while weeks of money sat owed.
 */
export async function createAdminBooking(input: {
  artistUserId: number;
  clientUserId: number;
  artistRateDollars: number;
  clientRateDollars: number;
  startDate: Date;
  endDate: Date;
  isRecurring: boolean;
  /** Whether artistRateDollars is a per-hour rate or the whole booking. */
  rateType?: "hourly" | "flat" | null;
  recurringCadence?: string;
  locationAddress?: string | null;
  /** Structured Google Places data resolved from locationAddress. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
  description?: string;
  /** "HH:mm" Eastern — weekly classes remind the artist on each class day at this time. */
  reminderTime?: string | null;
  /** Scheduled hours per period — the placeholder estimate until the artist submits. */
  hours?: number | null;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  // Each class date of a weekly class is its own booking.
  if (input.isRecurring) return createClassDateBookings(input);

  // A one-off admin booking was never tagged with a rateType at all: these
  // ternaries sit BELOW the isRecurring early-return, so they always evaluated
  // to null. An hourly manual booking stored the unit rate in artistRate with
  // nothing saying it was per-hour, and every later stage read it as the whole
  // total -- $60/hr x 3 hrs invoiced as $60 (GitHub #4).
  const isHourly = input.rateType === "hourly";
  const unit = input.artistRateDollars ?? 0;
  const scheduledHours = Number(input.hours ?? 0);
  // artistRate/clientRate always hold the booking TOTAL on this kind of row.
  const artistTotal = isHourly && scheduledHours > 0
    ? Math.round(unit * scheduledHours * 100) / 100
    : unit;
  const clientTotal = isHourly && scheduledHours > 0
    ? artistTotal + processingFeeFor(artistTotal)
    : input.clientRateDollars;

  const [result] = await db.insert(bookings).values({
    clientUserId: input.clientUserId,
    artistUserId: input.artistUserId,
    rateType: isHourly ? "hourly" : "flat",
    hourlyRate: isHourly ? unit : null,
    flatRate: isHourly ? null : unit,
    artistRate: artistTotal,
    clientRate: clientTotal,
    startDate: input.startDate,
    endDate: input.endDate,
    locationAddress: input.locationAddress ?? null,
    locationLat: input.locationLat ?? null,
    locationLng: input.locationLng ?? null,
    locationCity: input.locationCity ?? null,
    locationState: input.locationState ?? null,
    locationPlaceId: input.locationPlaceId ?? null,
    description: input.description ?? null,
    hours: input.hours ?? null,
    bookingStatus: "Confirmed",
    paymentStatus: "Unpaid",
    paymentMethod: "artswrk",
    isAdminBooking: true,
    isRecurring: input.isRecurring,
    recurringCadence: input.recurringCadence ?? null,
  } as any);

  const bookingId = (result as any).insertId as number;

  const periods = computeAdminPeriods(input.startDate, input.endDate, input.isRecurring, input.recurringCadence, input.reminderTime);
  if (periods.length > 0) {
    await db.insert(bookingPeriods).values(
      periods.map((p, i) => ({
        bookingId,
        periodNumber: i + 1,
        periodStart: p.start,
        periodEnd: p.end,
        notifyArtistAt: p.notifyAt,
        status: "upcoming",
      }))
    );
  }

  return bookingId;
}

/** Get all admin bookings (admin list view) with artist + client names. */
export async function listAdminBookings({
  search,
  limit = 50,
  offset = 0,
}: {
  search?: string;
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { bookings: [], total: 0 };

  const artistUser = db.select().from(users).as("artistUser");
  const clientUser = db.select().from(users).as("clientUser");

  const where = and(
    eq(bookings.isAdminBooking as any, true),
    search
      ? or(
          like(sql`artistUser.firstName`, `%${search}%`),
          like(sql`clientUser.clientCompanyName`, `%${search}%`),
          like(bookings.description, `%${search}%`),
        )
      : undefined,
  );

  const rows = await db.execute(`
    SELECT
      b.id, b.bookingStatus, b.paymentStatus, b.artistRate, b.clientRate,
      b.startDate, b.endDate, b.isRecurring, b.recurringCadence,
      b.locationAddress, b.description, b.hours, b.createdAt,
      a.id AS artistId, a.firstName AS artistFirstName, a.lastName AS artistLastName,
      a.name AS artistName, a.profilePicture AS artistProfilePicture, a.email AS artistEmail,
      c.id AS clientId, c.firstName AS clientFirstName, c.lastName AS clientLastName,
      c.name AS clientName, c.clientCompanyName, c.email AS clientEmail,
      b.rateType, b.hourlyRate, b.flatRate, b.recurringSeriesId,
      b.isAdminBooking,
      b.manualArtistTotal, b.manualClientTotal,
      (SELECT COUNT(*) FROM booking_periods bp WHERE bp.bookingId = b.id) AS totalPeriods,
      (SELECT COUNT(*) FROM booking_periods bp WHERE bp.bookingId = b.id AND bp.status = 'client_paid') AS paidPeriods,
      (SELECT COUNT(*) FROM booking_periods bp WHERE bp.bookingId = b.id AND bp.status = 'open') AS openPeriods
    FROM bookings b
    LEFT JOIN users a ON b.artistUserId = a.id
    LEFT JOIN users c ON b.clientUserId = c.id
    WHERE b.isAdminBooking = 1
    ORDER BY b.createdAt DESC
    LIMIT ${limit} OFFSET ${offset}
  `);

  const countResult = await db.execute(
    `SELECT COUNT(*) AS total FROM bookings WHERE isAdminBooking = 1`
  );

  return {
    bookings: (rows[0] as unknown as any[]),
    total: Number((countResult[0] as unknown as any[])[0]?.total ?? 0),
  };
}

/** Get a single admin booking with its periods (for admin detail view). */
export async function getAdminBookingDetail(bookingId: number) {
  const db = await getDb();
  if (!db) return null;

  const rows = await db.execute(`
    SELECT
      b.id, b.bookingStatus, b.paymentStatus, b.artistRate, b.clientRate,
      b.rateType, b.hourlyRate, b.flatRate, b.recurringSeriesId, b.isAdminBooking,
      b.manualArtistTotal, b.manualClientTotal,
      b.startDate, b.endDate, b.isRecurring, b.recurringCadence,
      b.locationAddress, b.description, b.hours, b.createdAt,
      a.id AS artistId, a.firstName AS artistFirstName, a.lastName AS artistLastName,
      a.name AS artistName, a.profilePicture AS artistProfilePicture, a.email AS artistEmail,
      c.id AS clientId, c.firstName AS clientFirstName, c.lastName AS clientLastName,
      c.name AS clientName, c.clientCompanyName, c.email AS clientEmail
    FROM bookings b
    LEFT JOIN users a ON b.artistUserId = a.id
    LEFT JOIN users c ON b.clientUserId = c.id
    WHERE b.id = ${bookingId} AND b.isAdminBooking = 1
    LIMIT 1
  `);

  const booking = (rows[0] as unknown as any[])[0];
  if (!booking) return null;

  const periods = await db
    .select()
    .from(bookingPeriods)
    .where(eq(bookingPeriods.bookingId, bookingId))
    .orderBy(asc(bookingPeriods.periodNumber));

  return { ...booking, periods };
}

/** Get all periods for a booking. */
export async function getBookingPeriodsForBooking(bookingId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(bookingPeriods)
    .where(eq(bookingPeriods.bookingId, bookingId))
    .orderBy(asc(bookingPeriods.periodNumber));
}

/** Get a single booking period by id. */
export async function getBookingPeriodById(periodId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.select().from(bookingPeriods).where(eq(bookingPeriods.id, periodId)).limit(1);
  return rows[0] ?? null;
}

/** Artist submits hours for a period and gets back an invoice token. */
export async function submitBookingPeriod(
  periodId: number,
  data: { actualHours: number; artistNotes?: string; invoicePaymentToken: string; invoiceStripeCheckoutUrl?: string; invoiceTotalCents: number }
) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(bookingPeriods).set({
    actualHours: data.actualHours,
    artistNotes: data.artistNotes ?? null,
    artistSubmittedAt: new Date(),
    status: "artist_submitted",
    invoicePaymentToken: data.invoicePaymentToken,
    invoiceStripeCheckoutUrl: data.invoiceStripeCheckoutUrl ?? null,
    invoiceTotalCents: data.invoiceTotalCents,
  } as any).where(eq(bookingPeriods.id, periodId));
}

/** Mark a period's invoice as paid. */
export async function markPeriodInvoicePaid(periodId: number, paymentIntentId: string) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(bookingPeriods).set({
    invoicePaidAt: new Date(),
    invoiceStripePaymentIntentId: paymentIntentId,
    status: "client_paid",
  } as any).where(eq(bookingPeriods.id, periodId));
}

/** Look up a period by its invoice token (for the /invoice/:token payment page). */
export async function getBookingPeriodByInvoiceToken(token: string) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db.execute(sql`
    SELECT
      bp.*,
      b.rateType, b.hourlyRate, b.flatRate, b.hours,
      b.manualArtistTotal, b.manualClientTotal,
      b.artistRate, b.clientRate, b.description AS jobDescription, b.locationAddress, b.startDate AS bookingStart,
      a.firstName AS artistFirstName, a.lastName AS artistLastName, a.name AS artistName, a.email AS artistEmail,
      c.firstName AS clientFirstName, c.lastName AS clientLastName, c.clientCompanyName, c.email AS clientEmail
    FROM booking_periods bp
    JOIN bookings b ON bp.bookingId = b.id
    LEFT JOIN users a ON b.artistUserId = a.id
    LEFT JOIN users c ON b.clientUserId = c.id
    WHERE bp.invoicePaymentToken = ${token} AND COALESCE(b.deleted, 0) = 0
    LIMIT 1
  `);
  const row = (rows[0] as unknown as any[])[0];
  if (!row) return null;
  const reimbList = await getReimbursementsByPeriodId(row.id);
  const reimbursementsTotal = reimbList.reduce((s, r: any) => s + (r.value ?? 0), 0);
  return { ...row, isPeriodInvoice: true, reimbursementsTotal };
}

/** Same as approveArtswrkInvoice, for the period-booking flow. */
export async function approveBookingPeriodInvoice(
  periodId: number,
  opts: { actualHours?: number; invoiceStripeCheckoutUrl: string; invoiceTotalCents: number }
): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db
    .update(bookingPeriods)
    .set({
      ...(opts.actualHours !== undefined ? { actualHours: opts.actualHours } : {}),
      invoiceStripeCheckoutUrl: opts.invoiceStripeCheckoutUrl,
      invoiceTotalCents: opts.invoiceTotalCents,
    } as any)
    .where(eq(bookingPeriods.id, periodId));
}

/** Withdraw this week's invoice, not the season's parent invoice. */
export async function withdrawBookingPeriodInvoice(input: {
  periodId: number;
  actorUserId?: number | null;
  actorRole: string;
  reason: string;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const period = await getBookingPeriodById(input.periodId);
  if (!period) throw new Error("Week not found");
  if (period.invoicePaidAt || period.status === "client_paid" || period.status === "paid") {
    throw new Error("This week has been paid, so its expenses are fixed.");
  }
  const { expireUnpaidInvoiceCheckout } = await import("./invoiceInvalidation");
  await expireUnpaidInvoiceCheckout(period.invoiceStripeCheckoutUrl);
  const [result] = await db.execute(sql`
    UPDATE booking_periods
    SET status = 'open', artistSubmittedAt = NULL,
        invoicePaymentToken = NULL, invoiceTotalCents = NULL,
        invoiceStripeCheckoutUrl = NULL, updatedAt = NOW()
    WHERE id = ${input.periodId} AND invoicePaidAt IS NULL
      AND COALESCE(status, '') NOT IN ('client_paid', 'paid')`);
  if (Number((result as any).affectedRows) === 0) throw new Error("This week's invoice changed; reload before editing it.");
  await recordBookingAudit([{
    bookingId: period.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "invoice_void",
    field: "bookingPeriodId",
    oldValue: String(input.periodId),
    reason: input.reason,
  }]);
}

/**
 * What this artist still has to invoice, for the "Submit invoice for N bookings"
 * prompt. Only counts work whose date has passed.
 *
 * A weekly class booking is counted by its open weeks ONLY. Counting the parent
 * booking row too (it has a start date and never carries a whole-booking invoice)
 * double-counted it — Marlon showed 3 when he had 1.
 */
export async function getArtistInvoicesAwaiting(artistUserId: number): Promise<{
  total: number;
  weeks: Array<{ periodId: number; bookingId: number; classDay: Date; hours: number | null; rate: number | null; studio: string | null }>;
  bookings: Array<{ bookingId: number; startDate: Date; rate: number | null; studio: string | null }>;
}> {
  const db = await getDb();
  if (!db) return { total: 0, weeks: [], bookings: [] };
  const today = easternDateString(new Date());

  const weekRows = await db.execute(`
    SELECT p.id AS periodId, p.bookingId, p.periodStart AS classDay, b.hours, b.artistRate AS rate,
           SUBSTRING_INDEX(b.description, '\n', 1) AS studio
    FROM booking_periods p
    JOIN bookings b ON b.id = p.bookingId
    WHERE b.artistUserId = ${Number(artistUserId)}
      AND p.status = 'open'
      AND DATE(p.periodStart) < '${today}'
      AND COALESCE(b.deleted, 0) = 0
      AND COALESCE(b.bookingStatus, '') <> 'Cancelled'
    ORDER BY p.periodStart ASC
    LIMIT 100`);

  const bookingRows = await db.execute(`
    SELECT b.id AS bookingId, b.startDate, b.artistRate AS rate,
           COALESCE(c.clientCompanyName, c.name, SUBSTRING_INDEX(b.description, '\n', 1)) AS studio
    FROM bookings b
    LEFT JOIN users c ON c.id = b.clientUserId
    WHERE b.artistUserId = ${Number(artistUserId)}
      AND COALESCE(b.deleted, 0) = 0
      -- Weekly classes are invoiced per week; the parent row never is.
      AND NOT (COALESCE(b.isAdminBooking, 0) = 1 AND COALESCE(b.isRecurring, 0) = 1)
      AND COALESCE(b.bookingStatus, '') NOT IN ('Cancelled', 'Completed')
      AND COALESCE(b.paymentStatus, '') NOT IN ('Paid', 'Refunded')
      AND COALESCE(b.paymentMethod, 'artswrk') = 'artswrk'
      AND b.artswrkInvoiceSubmittedAt IS NULL
      AND b.startDate IS NOT NULL
      AND b.startDate < NOW()
    ORDER BY b.startDate ASC
    LIMIT 100`);

  const weeks = (weekRows[0] as unknown as any[]) ?? [];
  const bookings = (bookingRows[0] as unknown as any[]) ?? [];
  return { total: weeks.length + bookings.length, weeks, bookings };
}

/** Get all admin bookings for an artist (for artist's Bookings page). */
export async function getArtistAdminBookings(artistUserId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(`
    SELECT
      b.id, b.bookingStatus, b.rateType, b.hourlyRate, b.flatRate,
      b.artistRate, b.clientRate, b.startDate, b.endDate,
      b.isRecurring, b.recurringCadence, b.locationAddress, b.description, b.hours,
      c.clientCompanyName, c.firstName AS clientFirstName, c.lastName AS clientLastName, c.name AS clientName
    FROM bookings b
    LEFT JOIN users c ON b.clientUserId = c.id
    WHERE b.artistUserId = ${artistUserId} AND b.isAdminBooking = 1
      AND b.deleted = 0 AND b.recurringSeriesId IS NULL
    ORDER BY b.startDate DESC
  `);
  const bookingRows = (rows[0] as unknown as any[]);
  if (bookingRows.length === 0) return [];

  const ids = bookingRows.map((b: any) => b.id);
  const periods = await db
    .select()
    .from(bookingPeriods)
    .where(inArray(bookingPeriods.bookingId, ids))
    .orderBy(asc(bookingPeriods.periodNumber));

  return bookingRows.map((b: any) => ({
    ...b,
    periods: periods.filter((p) => p.bookingId === b.id),
  }));
}

/** Get all admin bookings for a client (for client's Bookings page). */
export async function getClientAdminBookings(clientUserId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.execute(`
    SELECT
      b.id, b.bookingStatus, b.rateType, b.hourlyRate, b.flatRate,
      b.artistRate, b.clientRate, b.startDate, b.endDate,
      b.isRecurring, b.recurringCadence, b.locationAddress, b.description, b.hours,
      a.firstName AS artistFirstName, a.lastName AS artistLastName, a.name AS artistName,
      a.profilePicture AS artistProfilePicture, a.slug AS artistSlug
    FROM bookings b
    LEFT JOIN users a ON b.artistUserId = a.id
    WHERE b.clientUserId = ${clientUserId} AND b.isAdminBooking = 1
      AND b.deleted = 0 AND b.isRecurring = 1
    ORDER BY b.startDate DESC
  `);
  const bookingRows = (rows[0] as unknown as any[]);
  if (bookingRows.length === 0) return [];

  const ids = bookingRows.map((b: any) => b.id);
  const periods = await db
    .select()
    .from(bookingPeriods)
    .where(inArray(bookingPeriods.bookingId, ids))
    .orderBy(asc(bookingPeriods.periodNumber));

  return bookingRows.map((b: any) => ({
    ...b,
    periods: periods.filter((p) => p.bookingId === b.id),
  }));
}

/** Mark a period as notified and return the period. Called by the notification cron. */
export async function markPeriodNotified(periodId: number) {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.update(bookingPeriods).set({
    artistNotifiedAt: new Date(),
    status: "open",
  } as any).where(eq(bookingPeriods.id, periodId));
}

/**
 * Weeks whose reminder is due, for the automated sweep. `recent` is 1 only when
 * the reminder falls on today's Eastern date; a week from an earlier day is
 * opened for submission without an email, so a backlog (old test bookings,
 * scheduler downtime) never turns into a burst of stale "Complete Your Booking"
 * emails. Skipped weeks never match. `now` is a parameter so it can be dry-run.
 */
export async function getDuePeriodReminders(now: Date = new Date()) {
  const db = await getDb();
  if (!db) return [];
  const w = reminderWindow(now);
  const rows = await db.execute(`
    SELECT bp.id, bp.bookingId, bp.periodStart, bp.notifyArtistAt,
      ${periodReminderIsTodaySql(w)} AS recent,
      a.email AS artistEmail, a.firstName AS artistFirstName
    FROM booking_periods bp
    JOIN bookings b ON bp.bookingId = b.id
    LEFT JOIN users a ON b.artistUserId = a.id
    WHERE bp.status = 'upcoming'
      AND bp.artistNotifiedAt IS NULL
      AND ${periodReminderDueSql(w)}
      AND (b.deleted IS NULL OR b.deleted = 0)
      AND COALESCE(b.bookingStatus, '') <> 'Cancelled'
    ORDER BY bp.notifyArtistAt ASC
    LIMIT 200
  `);
  return rows[0] as unknown as Array<{
    id: number; bookingId: number; periodStart: Date; notifyArtistAt: Date; recent: number;
    artistEmail: string | null; artistFirstName: string | null;
  }>;
}

/**
 * Skip a class week (holiday) or restore it. Only weeks without submitted
 * hours can be skipped. Restoring a week whose reminder time has already passed
 * re-opens it for submission without re-sending the reminder.
 */
export async function setPeriodSkipped(periodId: number, skipped: boolean): Promise<string> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [period] = await db.select().from(bookingPeriods).where(eq(bookingPeriods.id, periodId)).limit(1);
  if (!period) throw new Error("Week not found.");

  if (skipped) {
    if (!["upcoming", "open"].includes(period.status ?? "")) {
      throw new Error("Hours have already been submitted for this week, so it can't be skipped.");
    }
    await db.update(bookingPeriods).set({ status: "skipped" } as any).where(eq(bookingPeriods.id, periodId));
    return "skipped";
  }

  if (period.status !== "skipped") return period.status ?? "upcoming";
  const due = period.notifyArtistAt != null && new Date(period.notifyArtistAt) <= new Date();
  const status = due || period.artistNotifiedAt ? "open" : "upcoming";
  await db.update(bookingPeriods).set({
    status,
    ...(due && !period.artistNotifiedAt ? { artistNotifiedAt: new Date() } : {}),
  } as any).where(eq(bookingPeriods.id, periodId));
  return status;
}

/** Return all periods due for notification (notifyArtistAt <= now, not yet notified). */
export async function getDuePeriods() {
  const db = await getDb();
  if (!db) return [];
  const now = new Date();
  const rows = await db.execute(`
    SELECT
      bp.id, bp.bookingId, bp.periodNumber, bp.periodStart, bp.periodEnd, bp.notifyArtistAt,
      b.artistRate, b.clientRate, b.description,
      a.id AS artistUserId, a.email AS artistEmail, a.firstName AS artistFirstName,
      c.clientCompanyName, c.firstName AS clientFirstName
    FROM booking_periods bp
    JOIN bookings b ON bp.bookingId = b.id
    LEFT JOIN users a ON b.artistUserId = a.id
    LEFT JOIN users c ON b.clientUserId = c.id
    WHERE bp.status = 'upcoming'
      AND bp.artistNotifiedAt IS NULL
      AND bp.notifyArtistAt <= NOW()
    ORDER BY bp.notifyArtistAt ASC
    LIMIT 100
  `);
  return rows[0] as unknown as any[];
}

/** Get reimbursements for a booking period. */
export async function getReimbursementsByPeriodId(periodId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(reimbursements)
    .where(eq(reimbursements.bookingPeriodId as any, periodId));
}

// ── Saved Artists (Favorites) ─────────────────────────────────────────────────

export async function getSavedArtistsByClientId(clientUserId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      savedId: savedArtists.id,
      artistUserId: savedArtists.artistUserId,
      savedAt: savedArtists.createdAt,
      artistFirstName: users.firstName,
      artistLastName: users.lastName,
      artistName: users.name,
      artistProfilePicture: users.profilePicture,
      artistSlug: users.slug,
      artistBio: users.bio,
      artistLocation: users.location,
    })
    .from(savedArtists)
    .leftJoin(users, eq(savedArtists.artistUserId, users.id))
    .where(eq(savedArtists.clientUserId, clientUserId))
    .orderBy(desc(savedArtists.createdAt));
}

export async function toggleSavedArtist(
  clientUserId: number,
  artistUserId: number
): Promise<{ saved: boolean }> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");

  const existing = await db
    .select({ id: savedArtists.id })
    .from(savedArtists)
    .where(and(eq(savedArtists.clientUserId, clientUserId), eq(savedArtists.artistUserId, artistUserId)))
    .limit(1);

  if (existing.length > 0) {
    await db.delete(savedArtists).where(
      and(eq(savedArtists.clientUserId, clientUserId), eq(savedArtists.artistUserId, artistUserId))
    );
    return { saved: false };
  } else {
    await db.insert(savedArtists).values({ clientUserId, artistUserId });
    return { saved: true };
  }
}

// ── Company Page ──────────────────────────────────────────────────────────────

export async function upsertClientCompany(ownerUserId: number, data: {
  name?: string;
  description?: string | null;
  logo?: string | null;
  website?: string | null;
  locationAddress?: string | null;
  /** Structured Google Places data resolved from locationAddress. */
  locationLat?: string | null;
  locationLng?: string | null;
  locationCity?: string | null;
  locationState?: string | null;
  locationPlaceId?: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const existing = await db
    .select({ id: clientCompanies.id })
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, ownerUserId))
    .limit(1);
  if (existing.length > 0) {
    const updateData: Partial<typeof clientCompanies.$inferInsert> = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.logo !== undefined) updateData.logo = data.logo;
    if (data.website !== undefined) updateData.website = data.website;
    if (data.locationAddress !== undefined) updateData.locationAddress = data.locationAddress;
    if (data.locationLat !== undefined) updateData.locationLat = data.locationLat;
    if (data.locationLng !== undefined) updateData.locationLng = data.locationLng;
    if (data.locationCity !== undefined) updateData.locationCity = data.locationCity;
    if (data.locationState !== undefined) updateData.locationState = data.locationState;
    if (data.locationPlaceId !== undefined) updateData.locationPlaceId = data.locationPlaceId;
    if (Object.keys(updateData).length > 0) {
      await db.update(clientCompanies).set(updateData).where(eq(clientCompanies.ownerUserId, ownerUserId));
    }
  } else {
    await db.insert(clientCompanies).values({
      ownerUserId,
      name: data.name ?? "My Studio",
      description: data.description ?? null,
      logo: data.logo ?? null,
      website: data.website ?? null,
      locationAddress: data.locationAddress ?? null,
      locationLat: data.locationLat ?? null,
      locationLng: data.locationLng ?? null,
      locationCity: data.locationCity ?? null,
      locationState: data.locationState ?? null,
      locationPlaceId: data.locationPlaceId ?? null,
    });
  }
}

export async function updateClientCompanyById(
  id: number,
  ownerUserId: number,
  data: {
    name?: string;
    description?: string | null;
    logo?: string | null;
    website?: string | null;
    locationAddress?: string | null;
    /** Structured Google Places data resolved from locationAddress. */
    locationLat?: string | null;
    locationLng?: string | null;
    locationCity?: string | null;
    locationState?: string | null;
    locationPlaceId?: string | null;
    transportReimbursed?: boolean | null;
    transportDetails?: string | null;
  }
): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const updateData: Partial<typeof clientCompanies.$inferInsert> = {};
  if (data.name !== undefined) updateData.name = data.name;
  if (data.description !== undefined) updateData.description = data.description;
  if (data.logo !== undefined) updateData.logo = data.logo;
  if (data.website !== undefined) updateData.website = data.website;
  if (data.locationAddress !== undefined) updateData.locationAddress = data.locationAddress;
  if (data.locationLat !== undefined) updateData.locationLat = data.locationLat;
  if (data.locationLng !== undefined) updateData.locationLng = data.locationLng;
  if (data.locationCity !== undefined) updateData.locationCity = data.locationCity;
  if (data.locationState !== undefined) updateData.locationState = data.locationState;
  if (data.locationPlaceId !== undefined) updateData.locationPlaceId = data.locationPlaceId;
  if (data.transportReimbursed !== undefined) updateData.transportReimbursed = data.transportReimbursed;
  if (data.transportDetails !== undefined) updateData.transportDetails = data.transportDetails;
  if (Object.keys(updateData).length > 0) {
    await db.update(clientCompanies)
      .set(updateData)
      .where(and(eq(clientCompanies.id, id), eq(clientCompanies.ownerUserId, ownerUserId)));
  }
}

export async function getPublicCompanyPage(userId: number) {
  const db = await getDb();
  if (!db) return null;
  const [owner] = await db
    .select({
      id: users.id,
      name: users.name,
      firstName: users.firstName,
      lastName: users.lastName,
      clientCompanyName: users.clientCompanyName,
      profilePicture: users.profilePicture,
      slug: users.slug,
      artswrkPro: users.artswrkPro,
      artswrkBasic: users.artswrkBasic,
      location: users.location,
      instagram: users.instagram,
      website: users.website,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!owner) return null;
  const allCompanies = await db
    .select()
    .from(clientCompanies)
    .where(eq(clientCompanies.ownerUserId, userId))
    .orderBy(asc(clientCompanies.id));
  const activeJobs = await db
    .select({
      id: jobs.id,
      slug: jobs.slug,
      title: jobs.title,
      description: jobs.description,
      locationAddress: jobs.locationAddress,
      startDate: jobs.startDate,
      requestStatus: jobs.requestStatus,
      bubbleClientCompanyId: jobs.bubbleClientCompanyId,
      isBoosted: jobs.isBoosted,
      boostEndDate: jobs.boostEndDate,
    })
    .from(jobs)
    .where(and(eq(jobs.clientUserId, userId), inArray(jobs.requestStatus, ["Active", "Confirmed"])))
    .orderBy(desc(jobs.isBoosted), desc(jobs.id))
    .limit(30);
  return {
    owner,
    company: allCompanies[0] ?? null,
    companies: allCompanies,
    jobs: activeJobs,
  };
}

/**
 * The studios an artist may invoice: every one they already have a booking
 * with, most recently worked first.
 *
 * An artist writing their own invoice chooses from this list and nothing else.
 * A free-text studio field would let anyone send a payment request to any
 * email on the platform, so the relationship has to already exist — the same
 * rule the messaging side uses.
 */
export async function getArtistPastClients(artistUserId: number): Promise<Array<{
  clientUserId: number;
  name: string;
  logo: string | null;
  lastWorkedAt: Date | null;
  lastHourlyRate: number | null;
}>> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({
      clientUserId: bookings.clientUserId,
      companyName: users.clientCompanyName,
      firstName: users.firstName,
      name: users.name,
      logo: users.profilePicture,
      startDate: bookings.startDate,
      hourlyRate: bookings.hourlyRate,
      artistRate: bookings.artistRate,
      rateType: bookings.rateType,
    })
    .from(bookings)
    .innerJoin(users, eq(bookings.clientUserId, users.id))
    .where(and(eq(bookings.artistUserId, artistUserId), eq(bookings.deleted, false)))
    .orderBy(desc(bookings.startDate));

  const seen = new Map<number, {
    clientUserId: number; name: string; logo: string | null;
    lastWorkedAt: Date | null; lastHourlyRate: number | null;
  }>();
  for (const r of rows) {
    if (r.clientUserId == null || seen.has(r.clientUserId)) continue;
    seen.set(r.clientUserId, {
      clientUserId: r.clientUserId,
      name: r.companyName ?? r.name ?? r.firstName ?? `Studio #${r.clientUserId}`,
      logo: r.logo ?? null,
      lastWorkedAt: r.startDate ?? null,
      // Prefills the rate box with what this studio last paid them per hour.
      // Only a genuine per-hour rate: artistRate is a total on most rows.
      lastHourlyRate: r.rateType === "hourly" ? (r.hourlyRate ?? null) : null,
    });
  }
  return [...seen.values()];
}

/**
 * A booking the artist raised themselves to invoice a studio for time worked.
 *
 * Stored as an ordinary completed booking so it behaves like every other one
 * downstream — the studio's review page, the Stripe charge, the receipt, the
 * wallet and the revenue reports all read it without a special case.
 */
export async function createArtistInvoiceBooking(input: {
  artistUserId: number;
  clientUserId: number;
  /** "hourly" bills rate x hours; "flat" bills the amount as given. */
  rateType: "hourly" | "flat";
  hourlyRate: number | null;
  flatRate: number | null;
  /** The booking total either way — what the artist is owed before the fee. */
  totalDollars: number;
  hours: number | null;
  startDate: Date;
  description: string;
}): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const [result] = await db.insert(bookings).values({
    clientUserId: input.clientUserId,
    artistUserId: input.artistUserId,
    rateType: input.rateType,
    hourlyRate: input.hourlyRate,
    flatRate: input.flatRate,
    // Legacy columns hold the booking TOTAL, as they do on every other row.
    artistRate: input.totalDollars,
    clientRate: input.totalDollars,
    startDate: input.startDate,
    endDate: input.startDate,
    description: input.description,
    hours: input.hours,
    bookingStatus: "Confirmed",
    paymentStatus: "Unpaid",
    paymentMethod: "artswrk",
    // Raised outside the job flow, like an admin booking, so the dashboards
    // that key off a job application don't go looking for one.
    isAdminBooking: true,
    isRecurring: false,
  } as any);
  return (result as any).insertId as number;
}

/**
 * The client sent an invoice back instead of paying it.
 *
 * Everything the submission wrote is undone — the payment token, the stored
 * total and any checkout link — and the booking returns to Confirmed, which
 * puts it back on the artist's dashboard as work to complete. They fix the
 * hours or the rate and submit again; the old link stops working, so a
 * disputed amount can never be paid by someone following a stale email.
 *
 * The reason itself is not a column: it goes to the artist by email and into
 * their conversation with the client, where it stays readable by both sides.
 */
export async function declineArtswrkInvoice(bookingId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(bookings)
    .set({
      artswrkInvoiceSubmittedAt: null,
      invoicePaymentToken: null,
      invoiceTotalCents: null,
      invoiceStripeCheckoutUrl: null,
      bookingStatus: "Confirmed",
      paymentStatus: "Unpaid",
    } as any)
    .where(eq(bookings.id, bookingId));
}

/**
 * Every affiliation, including ones no artist carries yet.
 *
 * getAllAffiliations inner-joins user_affiliations, so it only ever returns
 * affiliations that already have at least one artist — 27 of the 36 on file.
 * That is right for a public filter (an empty one filters to nothing) and
 * wrong for an admin picker, where it also made a new affiliation impossible:
 * you could not tag the first artist with it, so it never became selectable.
 */
export async function getAllAffiliationsForAdmin(): Promise<Array<{
  id: number; display: string; logoUrl: string | null; artistCount: number;
}>> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: affiliations.id,
      display: affiliations.display,
      logoUrl: affiliations.logoUrl,
      artistCount: sql<number>`COUNT(${userAffiliations.id})`,
    })
    .from(affiliations)
    .leftJoin(userAffiliations, eq(userAffiliations.affiliationId, affiliations.id))
    .groupBy(affiliations.id, affiliations.display, affiliations.logoUrl)
    .orderBy(affiliations.display);
  return rows.map((r) => ({ ...r, artistCount: Number(r.artistCount ?? 0) }));
}

/**
 * The affiliation with this name, creating it if it is new.
 *
 * Matched case-insensitively on purpose: every text column here is
 * utf8mb4_bin, so a plain equality check treats "BOCO" and "boco" as
 * different schools and would quietly split one affiliation into two.
 */
export async function findOrCreateAffiliation(display: string): Promise<number> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const name = display.trim();
  if (!name) throw new Error("An affiliation needs a name.");

  const existing = await db
    .select({ id: affiliations.id })
    .from(affiliations)
    .where(sql`LOWER(${affiliations.display}) = LOWER(${name})`)
    .limit(1);
  if (existing[0]) return existing[0].id;

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const [result] = await db.insert(affiliations).values({ display: name, slug } as any);
  return (result as any).insertId as number;
}

/** Replace an artist's affiliations with exactly this set. */
export async function setArtistAffiliations(artistUserId: number, affiliationIds: number[]): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.delete(userAffiliations).where(eq(userAffiliations.artistUserId, artistUserId));
  const unique = [...new Set(affiliationIds)];
  if (unique.length) {
    await db.insert(userAffiliations).values(unique.map((affiliationId) => ({ artistUserId, affiliationId })));
  }
}

/** The affiliation ids an artist currently carries, for prefilling the admin form. */
export async function getArtistAffiliationIds(artistUserId: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ affiliationId: userAffiliations.affiliationId })
    .from(userAffiliations)
    .where(eq(userAffiliations.artistUserId, artistUserId));
  return rows.map((r) => r.affiliationId).filter((id): id is number => id != null);
}

// ── Booking edits ────────────────────────────────────────────────────────────

/**
 * Record a change to a booking.
 *
 * `bookings` had no audit columns at all, so until now there was no way to
 * answer "who changed this rate, and when". Every mutation below writes here
 * before it returns. One row per field changed, so a diff reads naturally.
 */
export async function recordBookingAudit(entries: Array<{
  bookingId: number;
  actorUserId?: number | null;
  actorRole: string;
  action: string;
  field?: string | null;
  oldValue?: string | null;
  newValue?: string | null;
  reason?: string | null;
}>): Promise<void> {
  if (!entries.length) return;
  const db = await getDb();
  if (!db) return;
  const rows = entries.map((e) => sql`(${e.bookingId}, ${e.actorUserId ?? null}, ${e.actorRole}, ${e.action},
    ${e.field ?? null}, ${e.oldValue ?? null}, ${e.newValue ?? null}, ${e.reason ?? null})`);
  await db.execute(sql`
    INSERT INTO booking_audit (bookingId, actorUserId, actorRole, action, field, oldValue, newValue, reason)
    VALUES ${sql.join(rows, sql`, `)}`);
}

/** A booking's change history, newest first. */
export async function getBookingAudit(bookingId: number, limit = 200) {
  const db = await getDb();
  if (!db) return [];
  const [rows] = await db.execute(sql`
    SELECT a.id, a.actorRole, a.action, a.field, a.oldValue, a.newValue, a.reason, a.createdAt,
           u.name AS actorName, u.email AS actorEmail
    FROM booking_audit a
    LEFT JOIN users u ON u.id = a.actorUserId
    WHERE a.bookingId = ${bookingId} ORDER BY a.createdAt DESC, a.id DESC LIMIT ${limit}`);
  return rows as unknown as any[];
}

/** Apply field changes to a booking and write one audit row per change. */
export async function applyBookingEdit(input: {
  bookingId: number;
  changes: Record<string, unknown>;
  actorUserId?: number | null;
  actorRole: string;
  reason?: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const before = await getBookingById(input.bookingId);
  if (!before) throw new Error("Booking not found");

  const fields = Object.keys(input.changes).filter(
    (k) => String((before as any)[k] ?? "") !== String(input.changes[k] ?? ""),
  );
  if (!fields.length) return;

  // Field names come from a fixed allowlist (shared/bookingEdits), never from
  // the caller, so they are safe to inline; the VALUES are parameterised.
  const assignments = fields.map((f) => sql`${sql.raw(f)} = ${input.changes[f] ?? null}`);
  await db.execute(sql`
    UPDATE bookings SET ${sql.join(assignments, sql`, `)}, updatedAt = NOW()
    WHERE id = ${input.bookingId}`);

  await recordBookingAudit(fields.map((f) => ({
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "edit",
    field: f,
    oldValue: (before as any)[f] == null ? null : String((before as any)[f]),
    newValue: input.changes[f] == null ? null : String(input.changes[f]),
    reason: input.reason ?? null,
  })));
}

/**
 * Cancel a booking, recording who, why, and how much notice there was.
 *
 * Cancelled rather than deleted: a class that was booked and called off is
 * part of the record, and `deleted` hides it from every list and report.
 */
export async function cancelBooking(input: {
  bookingId: number;
  actorUserId?: number | null;
  actorRole: string;
  reason: string;
  noticeHours: number | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    UPDATE bookings
    SET bookingStatus = 'Cancelled',
        cancelledAt = NOW(), cancelledByUserId = ${input.actorUserId ?? null},
        cancelledByRole = ${input.actorRole},
        cancellationReason = ${input.reason}, cancellationNoticeHours = ${input.noticeHours},
        invoicePaymentToken = NULL, invoiceStripeCheckoutUrl = NULL,
        updatedAt = NOW()
    WHERE id = ${input.bookingId} AND invoicePaidAt IS NULL`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "cancel",
    newValue: input.noticeHours == null ? null : `${input.noticeHours}h notice`,
    reason: input.reason,
  }]);
}

/** Record that a booking was paid outside the platform. Admin only. */
export async function markBookingPaidManually(input: {
  bookingId: number;
  totalCents: number;
  actorUserId?: number | null;
  reason: string;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    UPDATE bookings
    SET bookingStatus = 'Completed', paymentStatus = 'Paid',
        invoiceTotalCents = ${input.totalCents}, invoicePaidAt = NOW(),
        artswrkInvoiceSubmittedAt = COALESCE(artswrkInvoiceSubmittedAt, NOW()),
        invoicePaymentToken = NULL, invoiceStripeCheckoutUrl = NULL,
        updatedAt = NOW()
    WHERE id = ${input.bookingId} AND invoicePaidAt IS NULL`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: "admin",
    action: "mark_paid",
    newValue: `$${(input.totalCents / 100).toFixed(2)}`,
    reason: input.reason,
  }]);
}

/** Withdraw an outstanding invoice so an edit can't leave it stale. */
export async function withdrawBookingInvoice(input: {
  bookingId: number;
  actorUserId?: number | null;
  actorRole: string;
  reason: string;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  const booking = await getBookingById(input.bookingId);
  if (!booking) throw new Error("Booking not found");
  if (booking.invoicePaidAt || String(booking.paymentStatus ?? "").toLowerCase() === "paid") {
    throw new Error("This invoice has already been paid.");
  }
  const { expireUnpaidInvoiceCheckout } = await import("./invoiceInvalidation");
  await expireUnpaidInvoiceCheckout(booking.invoiceStripeCheckoutUrl);
  await db.execute(sql`
    UPDATE bookings
    SET artswrkInvoiceSubmittedAt = NULL, invoicePaymentToken = NULL,
        invoiceTotalCents = NULL, invoiceStripeCheckoutUrl = NULL,
        bookingStatus = CASE WHEN bookingStatus = 'Pay Now' THEN 'Confirmed' ELSE bookingStatus END,
        updatedAt = NOW()
    WHERE id = ${input.bookingId} AND invoicePaidAt IS NULL
      AND LOWER(COALESCE(paymentStatus, '')) <> 'paid'`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "invoice_void",
    reason: input.reason,
  }]);
}

/**
 * Late cancellations, for the admin view. Deliberately not shown on an
 * artist's or a studio's own profile — this is for spotting a pattern
 * internally, not for publishing a score at people.
 */
export async function getLateCancellations(opts: { sinceDays?: number; limit?: number } = {}) {
  const db = await getDb();
  if (!db) return [];
  const since = opts.sinceDays ?? 180;
  const [rows] = await db.execute(sql`
    SELECT b.id, b.cancelledAt, b.cancelledByRole, b.cancellationReason,
           b.cancellationNoticeHours, b.startDate,
           a.id AS artistId, a.name AS artistName,
           c.id AS clientId, COALESCE(c.clientCompanyName, c.name) AS clientName
    FROM bookings b
    LEFT JOIN users a ON a.id = b.artistUserId
    LEFT JOIN users c ON c.id = b.clientUserId
    WHERE b.cancelledAt IS NOT NULL
      AND b.cancelledAt >= NOW() - INTERVAL ${since} DAY
      AND b.cancellationNoticeHours IS NOT NULL
      AND b.cancellationNoticeHours < ${LATE_CANCELLATION_HOURS}
    ORDER BY b.cancelledAt DESC LIMIT ${opts.limit ?? 100}`);
  return rows as unknown as any[];
}

/**
 * Admin: reconcile our subscription columns against each other.
 *
 * We have three competing records of who is a paying subscriber, and they
 * disagree. Stripe is the real answer; this exists to measure the gap so
 * admin can see which of our rows need repair, not to be trusted as truth.
 *
 * The Bubble migration wrote many artist subscription IDs into
 * `clientSubscriptionId` — the client column — so an artist can look
 * unsubscribed here while still being billed by Stripe.
 */
export async function getSubscriptionReconciliation() {
  const db = await getDb();
  if (!db) return null;

  const [rows] = await db.execute(sql`
    SELECT
      SUM(artswrkPro = 1)                                              AS flaggedPro,
      SUM(planTier = 'artist_pro')                                     AS tierPro,
      SUM(artswrkBasic = 1)                                            AS flaggedBasic,
      SUM(planTier = 'artist_basic')                                   AS tierBasic,
      SUM(clientPremium = 1)                                           AS flaggedClientPremium,
      SUM(planTier = 'client_premium')                                 AS tierClientPremium,
      SUM(planTier LIKE 'artist_%' AND stripeSubscriptionId IS NOT NULL) AS artistsWithStripeId,
      SUM(planTier LIKE 'artist_%' AND clientSubscriptionId IS NOT NULL) AS artistIdsInClientColumn,
      SUM(planTier LIKE 'client_%' AND clientSubscriptionId IS NOT NULL) AS clientsWithStripeId,
      SUM(artswrkPro = 1 AND stripeSubscriptionId IS NULL
          AND clientSubscriptionId IS NULL)                            AS proWithNoStripeId,
      SUM(artswrkPro = 1 AND stripeSubscriptionId IS NULL
          AND clientSubscriptionId IS NOT NULL)                        AS proIdInWrongColumn,
      SUM(planTier = 'artist_free' AND (stripeSubscriptionId IS NOT NULL
          OR clientSubscriptionId IS NOT NULL))                        AS freeTierHoldingSubId
    FROM users
  `);
  const r = (rows as unknown as any[])?.[0] ?? {};
  const n = (k: string) => Number(r[k] ?? 0);

  const [tierRows] = await db.execute(sql`
    SELECT COALESCE(planTier, '(none)') AS tier, COUNT(*) AS n
    FROM users GROUP BY planTier ORDER BY n DESC
  `);

  return {
    byTier: ((tierRows as unknown as any[]) ?? []).map((t) => ({
      tier: String(t.tier), count: Number(t.n ?? 0),
    })),
    flaggedPro: n("flaggedPro"),
    tierPro: n("tierPro"),
    flaggedBasic: n("flaggedBasic"),
    tierBasic: n("tierBasic"),
    flaggedClientPremium: n("flaggedClientPremium"),
    tierClientPremium: n("tierClientPremium"),
    artistsWithStripeId: n("artistsWithStripeId"),
    artistIdsInClientColumn: n("artistIdsInClientColumn"),
    clientsWithStripeId: n("clientsWithStripeId"),
    proWithNoStripeId: n("proWithNoStripeId"),
    proIdInWrongColumn: n("proIdInWrongColumn"),
    freeTierHoldingSubId: n("freeTierHoldingSubId"),
  };
}

/** Admin: boost spend summary across all jobs.
 *
 * Boost spend is not stored as a total — it is a daily budget times a
 * duration, so every figure here is derived rather than read.
 */
export async function getBoostSummary() {
  const db = await getDb();
  if (!db) return null;
  const spend = sql`COALESCE(boostDailyBudget, 0) * COALESCE(boostDurationDays, 0)`;
  const [rows] = await db.execute(sql`
    SELECT
      COUNT(*)                                                    AS everBoosted,
      COALESCE(SUM(${spend}), 0)                                  AS allTimeSpend,
      SUM(boostEndDate IS NOT NULL AND boostEndDate > NOW())      AS liveNow,
      SUM(boostEndDate IS NOT NULL AND boostEndDate <= NOW())     AS expired,
      COALESCE(SUM(CASE WHEN boostStartDate >= DATE_SUB(NOW(), INTERVAL 30 DAY)
                   THEN ${spend} ELSE 0 END), 0)                  AS last30Spend,
      COUNT(DISTINCT clientUserId)                                AS distinctBuyers,
      COALESCE(AVG(NULLIF(${spend}, 0)), 0)                       AS avgSpend
    FROM jobs
    WHERE boostStartDate IS NOT NULL
       OR boostStripeSessionId IS NOT NULL
       OR COALESCE(boostDailyBudget, 0) > 0
  `);
  const r = (rows as unknown as any[])?.[0] ?? {};
  return {
    everBoosted: Number(r.everBoosted ?? 0),
    allTimeSpend: Number(r.allTimeSpend ?? 0),
    liveNow: Number(r.liveNow ?? 0),
    expired: Number(r.expired ?? 0),
    last30Spend: Number(r.last30Spend ?? 0),
    distinctBuyers: Number(r.distinctBuyers ?? 0),
    avgSpend: Number(r.avgSpend ?? 0),
  };
}

/* ------------------------------------------------------------------ *
 * Rate proposals
 *
 * An artist or a studio cannot change the rate alone -- it is what they
 * both agreed. One side proposes, the other accepts, and only the
 * acceptance moves any money. Everything here is recorded in the audit
 * trail, including the proposal that was never answered.
 * ------------------------------------------------------------------ */

/** Record a proposed rate. Changes nothing about what is owed. */
export async function proposeBookingRate(input: {
  bookingId: number;
  actorUserId: number;
  actorRole: string;
  hourlyRate?: number | null;
  flatRate?: number | null;
  reason?: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    UPDATE bookings
    SET proposedHourlyRate = ${input.hourlyRate ?? null},
        proposedFlatRate = ${input.flatRate ?? null},
        proposedRateBy = ${input.actorRole},
        proposedRateAt = NOW(),
        proposedRateReason = ${input.reason ?? null},
        updatedAt = NOW()
    WHERE id = ${input.bookingId}`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "propose_rate",
    field: input.hourlyRate != null ? "hourlyRate" : "flatRate",
    newValue: String(input.hourlyRate ?? input.flatRate ?? ""),
    reason: input.reason ?? null,
  }]);
}

/** Clear an open proposal without applying it. */
export async function clearBookingRateProposal(input: {
  bookingId: number;
  actorUserId: number;
  actorRole: string;
  /** "withdraw" by the proposer, or "decline" by the other side. */
  action: "withdraw_rate" | "decline_rate";
  reason?: string | null;
  proposedValue?: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    UPDATE bookings
    SET proposedHourlyRate = NULL, proposedFlatRate = NULL,
        proposedRateBy = NULL, proposedRateAt = NULL, proposedRateReason = NULL,
        updatedAt = NOW()
    WHERE id = ${input.bookingId}`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: input.action,
    oldValue: input.proposedValue ?? null,
    reason: input.reason ?? null,
  }]);
}

/**
 * Accept a proposed rate: apply it, recompute the totals, and clear the
 * proposal. One statement so a booking can never be left holding a rate
 * that was accepted but not applied.
 */
export async function acceptBookingRateProposal(input: {
  bookingId: number;
  actorUserId: number;
  actorRole: string;
  /** Totals worked out by the caller via the shared money module. */
  rateType: "hourly" | "flat";
  hourlyRate: number | null;
  flatRate: number | null;
  artistTotal: number;
  clientTotal: number;
  previousRate?: string | null;
}): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("DB unavailable");
  await db.execute(sql`
    UPDATE bookings
    SET rateType = ${input.rateType},
        hourlyRate = ${input.hourlyRate},
        flatRate = ${input.flatRate},
        artistRate = ${input.artistTotal},
        clientRate = ${input.clientTotal},
        totalArtistRate = ${input.artistTotal},
        totalClientRate = ${input.clientTotal},
        grossProfit = ${Math.max(0, Math.round((input.clientTotal - input.artistTotal) * 100) / 100)},
        proposedHourlyRate = NULL, proposedFlatRate = NULL,
        proposedRateBy = NULL, proposedRateAt = NULL, proposedRateReason = NULL,
        updatedAt = NOW()
    WHERE id = ${input.bookingId} AND invoicePaidAt IS NULL`);
  await recordBookingAudit([{
    bookingId: input.bookingId,
    actorUserId: input.actorUserId,
    actorRole: input.actorRole,
    action: "accept_rate",
    field: input.rateType === "hourly" ? "hourlyRate" : "flatRate",
    oldValue: input.previousRate ?? null,
    newValue: String(input.hourlyRate ?? input.flatRate ?? ""),
    reason: "Accepted the proposed rate",
  }]);
}

/**
 * Close a job to new applications because an artist was confirmed for it.
 *
 * Lambarri Dance Arts confirmed a tap sub and kept receiving submissions:
 * "Are we missing something we need to click to set everything up?" They
 * weren't -- confirming created the booking and left the job Active, so it
 * stayed in the public feed. The public feed reads requestStatus = 'Active'.
 *
 * Only ever moves a live job to Confirmed. A job the studio has paused,
 * deleted or completed keeps the status they chose.
 */
export async function markJobConfirmed(jobId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(jobs)
    .set({ requestStatus: "Confirmed" })
    .where(and(eq(jobs.id, jobId), eq(jobs.requestStatus, "Active")));
}

/** Mark an applicant as confirmed on a standard (non-enterprise) job. */
export async function markApplicantConfirmed(applicantId: number): Promise<void> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(interestedArtists)
    .set({ status: "Confirmed" })
    .where(eq(interestedArtists.id, applicantId));
}
