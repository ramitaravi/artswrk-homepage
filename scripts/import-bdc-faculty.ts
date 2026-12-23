/**
 * Load the BDC Faculty roster (faculty who opted in on the WRK Experience ×
 * BDC Faculty interest form) into the certified directory.
 *
 *   npx tsx scripts/import-bdc-faculty.ts path/to/bdc-faculty.json          # dry run
 *   npx tsx scripts/import-bdc-faculty.ts path/to/bdc-faculty.json --write  # apply
 *
 * Needs migrations 0061 and 0062. The JSON holds emails, rates and travel
 * dates and is NOT committed (the repo is public).
 *
 *   { "faculty": [ { "email", "firstName", "lastName", "city", "state",
 *       "artswrkUserId"?,                 // when they use another email on Artswrk
 *       "bio"?, "photoUrl"?, "credits"?, "styles"?, "sourceUrl"?,
 *       // no "bio": it is read from sourceUrl (their BDC Faculty page)
 *       "private": { "rate", "travel", "booking", "jobInterests", "notes" } } ] }
 *
 * What it does, per faculty member:
 *   - upserts their row (curated fields only overwrite when the file has them),
 *   - gives them one "BDC Faculty" license (status Active),
 *   - links them to their Artswrk account (same email, or artswrkUserId) and
 *     tags it with the "BDC Faculty" affiliation, filling ONLY empty profile
 *     fields (bio, photo) — never what the artist wrote.
 * Rate, travel and booking answers go to privateNotes: team-only, never public.
 *
 * It never sends email, never approves anyone (Brody reviews each profile in
 * Admin → Invite queue) and never creates Artswrk accounts.
 */
import mysql from "mysql2/promise";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as dotenv from "dotenv";
import { normalizeCertEmail } from "../shared/certified";
import { parseBdcFacultyBio } from "../shared/bdcFacultyPage";
import { recomputePrograms } from "./certified-recompute";
dotenv.config();

const WRITE = process.argv.includes("--write");
const FILE = process.argv.slice(2).find((a) => a.endsWith(".json"));
if (!FILE) { console.error("Pass the path of the BDC faculty JSON file."); process.exit(1); }
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL not set"); process.exit(1); }

type InFaculty = {
  email: string; firstName?: string; lastName?: string; city?: string; state?: string;
  artswrkUserId?: number; bio?: string; photoUrl?: string; credits?: string; styles?: string; sourceUrl?: string;
  private?: Record<string, unknown>;
};
const AFFILIATION = "BDC Faculty";
const AFFILIATION_LOGO = "/certified/bdc-faculty.png";
const cut = (v: unknown, n: number) => { const s = v == null ? "" : String(v).trim(); return s ? s.slice(0, n) : null; };

const raw: InFaculty[] = JSON.parse(readFileSync(FILE, "utf8")).faculty ?? [];
const rows = raw
  .map((f) => ({ ...f, email: normalizeCertEmail(f.email) }))
  .filter((f) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email));
console.log(`File: ${FILE} — ${raw.length} faculty, ${rows.length} with a usable email`);
console.log(WRITE ? "APPLYING\n" : "DRY RUN — nothing will be written\n");

// Bios come from each teacher's BDC Faculty page unless the file has one.
for (const f of rows) {
  if (f.bio || !f.sourceUrl) continue;
  try {
    const res = await fetch(f.sourceUrl, { headers: { "User-Agent": "Artswrk faculty import (contact@artswrk.com)" } });
    f.bio = (res.ok && parseBdcFacultyBio(await res.text())) || undefined;
  } catch (err: any) {
    console.warn(`  could not read ${f.sourceUrl}: ${err.message}`);
  }
}

const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, connectTimeout: 30000 });
const [userRows] = await c.query(
  `SELECT id, LOWER(TRIM(email)) AS email, bio, profilePicture FROM users WHERE email IN (?) OR id IN (?)`,
  [rows.map((r) => r.email), rows.map((r) => r.artswrkUserId ?? 0)],
) as any;
const byEmail = new Map<string, any>(userRows.map((u: any) => [u.email, u]));
const byId = new Map<number, any>(userRows.map((u: any) => [u.id, u]));
const accountFor = (f: InFaculty) => (f.artswrkUserId ? byId.get(f.artswrkUserId) : undefined) ?? byEmail.get(f.email);

const onArtswrk = rows.filter((f) => accountFor(f));
console.log(`On Artswrk already: ${onArtswrk.length}   New (unclaimed) profiles: ${rows.length - onArtswrk.length}`);
console.log(`With a bio: ${rows.filter((f) => f.bio).length}   With a headshot: ${rows.filter((f) => f.photoUrl).length}`);
for (const f of onArtswrk) {
  const u = accountFor(f);
  const fills = [!u.bio && f.bio ? "bio" : "", !u.profilePicture && f.photoUrl ? "photo" : ""].filter(Boolean);
  console.log(`  ${f.firstName} ${f.lastName} → user ${u.id}${fills.length ? `  (fill empty: ${fills.join(", ")})` : ""}`);
}
if (!WRITE) { console.log("\nNothing written — re-run with --write."); await c.end(); process.exit(0); }

const [affRows] = await c.query(`SELECT id FROM affiliations WHERE LOWER(display) = LOWER(?) LIMIT 1`, [AFFILIATION]) as any;
let affId: number = affRows[0]?.id;
if (!affId) {
  const [r] = await c.query(`INSERT INTO affiliations (display, slug, logoUrl, isPublic) VALUES (?, 'bdc-faculty', ?, 1)`, [AFFILIATION, AFFILIATION_LOGO]) as any;
  affId = r.insertId;
}

const now = new Date();
let linked = 0;
await c.beginTransaction();
try {
  for (const f of rows) {
    const u = accountFor(f);
    await c.query(
      `INSERT INTO certified_teachers (email, firstName, lastName, city, state, country, bio, photoUrl, credits, styles, sourceUrl,
         privateNotes, userId, claimedAt, sourceSyncedAt)
       VALUES (?, ?, ?, ?, ?, 'United States', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         firstName = COALESCE(firstName, VALUES(firstName)), lastName = COALESCE(lastName, VALUES(lastName)),
         city = COALESCE(city, VALUES(city)), state = COALESCE(state, VALUES(state)),
         bio = COALESCE(VALUES(bio), bio), photoUrl = COALESCE(VALUES(photoUrl), photoUrl),
         credits = COALESCE(VALUES(credits), credits), styles = COALESCE(VALUES(styles), styles),
         sourceUrl = COALESCE(VALUES(sourceUrl), sourceUrl), privateNotes = VALUES(privateNotes),
         userId = COALESCE(userId, VALUES(userId)), claimedAt = COALESCE(claimedAt, VALUES(claimedAt)),
         sourceSyncedAt = VALUES(sourceSyncedAt)`,
      [f.email, cut(f.firstName, 128), cut(f.lastName, 128), cut(f.city, 128), cut(f.state, 128),
        cut(f.bio, 5000), cut(f.photoUrl, 2000), cut(f.credits, 5000), cut(f.styles, 512), cut(f.sourceUrl, 512),
        JSON.stringify(f.private ?? {}), u?.id ?? null, u ? now : null, now],
    );
    const [[t]] = await c.query(`SELECT id, userId FROM certified_teachers WHERE email = ?`, [f.email]) as any;
    const key = "bdc:" + createHash("sha1").update(f.email).digest("hex").slice(0, 20);
    await c.query(
      `INSERT INTO certified_licenses (teacherId, sourceKey, program, licenseType, course, status)
       VALUES (?, ?, 'bdc-faculty', 'BDC Faculty', 'Broadway Dance Center Faculty', 'Active')
       ON DUPLICATE KEY UPDATE teacherId = VALUES(teacherId), status = 'Active'`,
      [t.id, key],
    );
    await recomputePrograms(c, [t.id]);
    if (t.userId) {
      linked++;
      await c.query(
        `INSERT INTO user_affiliations (affiliationId, artistUserId)
         SELECT ?, ? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM user_affiliations WHERE affiliationId = ? AND artistUserId = ?)`,
        [affId, t.userId, affId, t.userId],
      );
      // Fill only what's empty. Never overwrite what the artist wrote.
      await c.query(
        `UPDATE users SET
           bio = CASE WHEN (bio IS NULL OR bio = '') AND ? IS NOT NULL THEN ? ELSE bio END,
           profilePicture = CASE WHEN (profilePicture IS NULL OR profilePicture = '') AND ? IS NOT NULL THEN ? ELSE profilePicture END
         WHERE id = ?`,
        [cut(f.bio, 5000), cut(f.bio, 5000), cut(f.photoUrl, 2000), cut(f.photoUrl, 2000), t.userId],
      );
    }
  }
  await c.commit();
} catch (err: any) {
  await c.rollback();
  console.error("✗", err.message);
  await c.end();
  process.exit(1);
}
console.log(`\nDone. ${rows.length} BDC faculty loaded, ${linked} linked to Artswrk accounts. None approved or emailed.`);
await c.end();
