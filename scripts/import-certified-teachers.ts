/**
 * Load (or refresh) the certified teacher directory from a backoffice export.
 *
 *   npx tsx scripts/import-certified-teachers.ts path/to/certified-teachers.json          # dry run
 *   npx tsx scripts/import-certified-teachers.ts path/to/certified-teachers.json --write  # apply
 *
 * Needs migration 0061 (drizzle/0061_certified_teachers.sql) applied first.
 *
 * The JSON file holds teachers' emails and is NOT committed to this repo (the
 * repo is public). Generate it from the cleaned Acrobatic Arts / Tap Roots /
 * Aerial Arts workbook and pass its path here.
 *
 *   { "teachers": [ { "email", "firstName", "lastName", "city", "state",
 *       "country", "division", "hidden", "hiddenReason",
 *       "licenses": [ { "sourceKey", "licenseType", "course", "event",
 *                       "status", "startDate", "endDate" } ],
 *       "courses":  [ { "sourceKey", "program", "course", "startDate",
 *                       "endDate", "venue", "result" } ] } ] }
 *
 * Safe to re-run. For every teacher in the file it replaces their licenses and
 * courses with the file's, and updates their name and place. It never:
 *   - creates Artswrk accounts or sends email,
 *   - un-hides a teacher an admin hid, or
 *   - unlinks a teacher who has already claimed their profile.
 * Teachers already on Artswrk (same email) are linked and tagged with the
 * Acrobatic Arts / Tap Roots affiliation, so they appear under that filter on
 * Browse Artists too.
 */
import mysql from "mysql2/promise";
import { readFileSync } from "node:fs";
import * as dotenv from "dotenv";
import { recomputePrograms } from "./certified-recompute";
import {
  CERT_PROGRAMS,
  certProgramFromLicenseType,
  isCertifiedLicenseStatus,
  isCurrentLicenseStatus,
  licenseStatusRank,
  normalizeCertEmail,
} from "../shared/certified";
dotenv.config();

const WRITE = process.argv.includes("--write");
const FACULTY_KEYS = CERT_PROGRAMS.filter((p) => p.group === "faculty").map((p) => p.key);
const FILE = process.argv.slice(2).find((a) => a.endsWith(".json"));
if (!FILE) { console.error("Pass the path of the certified-teachers JSON file."); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set"); process.exit(1); }

type InLicense = { sourceKey: string; licenseType?: string; course?: string; event?: string; status?: string; startDate?: string | null; endDate?: string | null };
type InCourse = { sourceKey: string; program?: string; course?: string; startDate?: string | null; endDate?: string | null; venue?: string; result?: string };
type InTeacher = {
  email: string; firstName?: string; lastName?: string; city?: string; state?: string; country?: string;
  division?: string; hidden?: boolean; hiddenReason?: string; licenses: InLicense[]; courses?: InCourse[];
};

const cut = (v: unknown, n: number) => {
  const s = v == null ? "" : String(v).trim();
  return s ? s.slice(0, n) : null;
};
const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

const raw: InTeacher[] = JSON.parse(readFileSync(FILE, "utf8")).teachers ?? [];
console.log(`File: ${FILE} — ${raw.length} teachers`);
console.log(WRITE ? "APPLYING\n" : "DRY RUN — nothing will be written\n");

// ── Shape every teacher the same way the app reads them ─────────────────────
const seen = new Set<string>();
let skippedNoEmail = 0, skippedNotCertified = 0, skippedDuplicate = 0;
const teachers = [];
for (const t of raw) {
  const email = normalizeCertEmail(t.email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { skippedNoEmail++; continue; }
  if (seen.has(email)) { skippedDuplicate++; continue; }
  const licenses = (t.licenses ?? [])
    .filter((l) => l.sourceKey && isCertifiedLicenseStatus(l.status))
    .map((l) => ({ ...l, program: certProgramFromLicenseType(l.licenseType) }));
  if (!licenses.length) { skippedNotCertified++; continue; }
  seen.add(email);
  const programs = Array.from(new Set(licenses.map((l) => l.program)));
  const currentPrograms = Array.from(new Set(licenses.filter((l) => isCurrentLicenseStatus(l.status)).map((l) => l.program)));
  teachers.push({
    email,
    firstName: cut(t.firstName, 128), lastName: cut(t.lastName, 128),
    city: cut(t.city, 128), state: cut(t.state, 128), country: cut(t.country, 128), division: cut(t.division, 128),
    programs: programs.join(","), currentPrograms: currentPrograms.join(",") || null,
    isCurrent: currentPrograms.length > 0,
    statusRank: Math.min(...licenses.map((l) => licenseStatusRank(l.status))),
    hidden: !!t.hidden, hiddenReason: t.hidden ? cut(t.hiddenReason || "Hidden in source file", 256) : null,
    licenses,
    courses: (t.courses ?? []).filter((c) => c.sourceKey),
  });
}

const count = (f: (t: (typeof teachers)[number]) => boolean) => teachers.filter(f).length;
console.log(`Teachers to load:     ${teachers.length}`);
console.log(`  with a current license: ${count((t) => t.isCurrent)}`);
console.log(`  hidden (test/internal): ${count((t) => t.hidden)}`);
for (const p of CERT_PROGRAMS) console.log(`  ${p.label.padEnd(22)} ${count((t) => t.programs.split(",").includes(p.key))}`);
console.log(`Licenses: ${teachers.reduce((n, t) => n + t.licenses.length, 0)}   Courses: ${teachers.reduce((n, t) => n + t.courses.length, 0)}`);
console.log(`Skipped: ${skippedNoEmail} without a usable email, ${skippedNotCertified} never certified, ${skippedDuplicate} duplicate emails\n`);

const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, connectTimeout: 30000 });

// ── Who is already on Artswrk ───────────────────────────────────────────────
const [userRows] = await c.query(
  `SELECT id, LOWER(TRIM(email)) AS email FROM users
   WHERE email IS NOT NULL AND email <> '' AND deactivatedAt IS NULL`,
) as any;
const userByEmail = new Map<string, number>(userRows.map((u: any) => [u.email, u.id]));
const matched = teachers.filter((t) => userByEmail.has(t.email));
console.log(`Already on Artswrk (same email): ${matched.length}`);

if (!WRITE) {
  console.log("\nNothing written — re-run with --write.");
  await c.end();
  process.exit(0);
}

// ── Affiliations the linked accounts get tagged with ────────────────────────
async function affiliationId(display: string): Promise<number> {
  const [rows] = await c.query(`SELECT id FROM affiliations WHERE LOWER(display) = LOWER(?) ORDER BY id LIMIT 1`, [display]) as any;
  if (rows[0]) return rows[0].id;
  const slug = display.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const [r] = await c.query(`INSERT INTO affiliations (display, slug, isPublic) VALUES (?, ?, 1)`, [display, slug]) as any;
  return r.insertId;
}
const affIds = new Map<string, number>();
for (const name of Array.from(new Set(CERT_PROGRAMS.map((p) => p.affiliation)))) affIds.set(name, await affiliationId(name));

// ── Load in batches ─────────────────────────────────────────────────────────
const BATCH = 400;
const now = new Date();
let linked = 0, tagged = 0;
for (let i = 0; i < teachers.length; i += BATCH) {
  const batch = teachers.slice(i, i + BATCH);
  await c.beginTransaction();
  try {
    await c.query(
      `INSERT INTO certified_teachers
         (email, firstName, lastName, city, state, country, division, programs, currentPrograms,
          isCurrent, statusRank, userId, claimedAt, hidden, hiddenReason, sourceSyncedAt)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         firstName = VALUES(firstName), lastName = VALUES(lastName),
         city = VALUES(city), state = VALUES(state), country = VALUES(country), division = VALUES(division),
         programs = VALUES(programs), currentPrograms = VALUES(currentPrograms),
         isCurrent = VALUES(isCurrent), statusRank = VALUES(statusRank),
         userId = COALESCE(userId, VALUES(userId)), claimedAt = COALESCE(claimedAt, VALUES(claimedAt)),
         hidden = (hidden OR VALUES(hidden)), hiddenReason = COALESCE(hiddenReason, VALUES(hiddenReason)),
         sourceSyncedAt = VALUES(sourceSyncedAt)`,
      [batch.map((t) => {
        const uid = userByEmail.get(t.email) ?? null;
        return [t.email, t.firstName, t.lastName, t.city, t.state, t.country, t.division, t.programs, t.currentPrograms,
          t.isCurrent, t.statusRank, uid, uid ? now : null, t.hidden, t.hiddenReason, now];
      })],
    );
    const [idRows] = await c.query(
      `SELECT id, email, userId FROM certified_teachers WHERE email IN (?)`, [batch.map((t) => t.email)],
    ) as any;
    const byEmail = new Map<string, { id: number; userId: number | null }>(idRows.map((r: any) => [r.email, r]));
    const ids = idRows.map((r: any) => r.id);

    // Faculty rosters (BDC) are loaded by their own script: keep them.
    await c.query(`DELETE FROM certified_licenses WHERE teacherId IN (?) AND program NOT IN (?)`, [ids, FACULTY_KEYS]);
    await c.query(`DELETE FROM certified_courses WHERE teacherId IN (?)`, [ids]);
    const licRows = batch.flatMap((t) => t.licenses.map((l) => [byEmail.get(t.email)!.id, cut(l.sourceKey, 64), l.program,
      cut(l.licenseType, 128), cut(l.course, 256), cut(l.event, 256), cut(l.status, 64), day(l.startDate), day(l.endDate)]));
    if (licRows.length) {
      await c.query(
        `INSERT INTO certified_licenses (teacherId, sourceKey, program, licenseType, course, event, status, startDate, endDate)
         VALUES ? ON DUPLICATE KEY UPDATE teacherId = VALUES(teacherId), program = VALUES(program), licenseType = VALUES(licenseType),
           course = VALUES(course), event = VALUES(event), status = VALUES(status), startDate = VALUES(startDate), endDate = VALUES(endDate)`,
        [licRows],
      );
    }
    const courseRows = batch.flatMap((t) => t.courses.map((k) => [byEmail.get(t.email)!.id, cut(k.sourceKey, 64),
      cut(k.program, 64) ?? "acrobatic-arts", cut(k.course, 256), day(k.startDate), day(k.endDate), cut(k.venue, 256), cut(k.result, 64)]));
    if (courseRows.length) {
      await c.query(
        `INSERT INTO certified_courses (teacherId, sourceKey, program, course, startDate, endDate, venue, result)
         VALUES ? ON DUPLICATE KEY UPDATE teacherId = VALUES(teacherId), program = VALUES(program), course = VALUES(course),
           startDate = VALUES(startDate), endDate = VALUES(endDate), venue = VALUES(venue), result = VALUES(result)`,
        [courseRows],
      );
    }

    await recomputePrograms(c, ids);

    // Tag linked accounts with the matching affiliation(s).
    for (const t of batch) {
      const uid = byEmail.get(t.email)?.userId;
      if (!uid) continue;
      linked++;
      const names = new Set(t.programs.split(",").map((k) => CERT_PROGRAMS.find((p) => p.key === k)?.affiliation).filter(Boolean) as string[]);
      for (const name of Array.from(names)) {
        const [r] = await c.query(
          `INSERT INTO user_affiliations (affiliationId, artistUserId)
           SELECT ?, ? FROM DUAL WHERE NOT EXISTS
             (SELECT 1 FROM user_affiliations WHERE affiliationId = ? AND artistUserId = ?)`,
          [affIds.get(name), uid, affIds.get(name), uid],
        ) as any;
        tagged += r.affectedRows ?? 0;
      }
    }
    await c.commit();
    console.log(`  ✓ ${Math.min(i + BATCH, teachers.length)} / ${teachers.length}`);
  } catch (err: any) {
    await c.rollback();
    console.error(`  ✗ batch starting at ${i}: ${err.message}`);
    await c.end();
    process.exit(1);
  }
}

console.log(`\nDone. ${teachers.length} teachers loaded, ${linked} linked to Artswrk accounts, ${tagged} new affiliation tags.`);
await c.end();
