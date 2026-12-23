/**
 * Certified teacher directory — rules shared by the server, the import script
 * and the studio-side pages.
 *
 * The directory is built from the Acrobatic Arts / Aerial Arts / Tap Roots
 * backoffice. A certified teacher is NOT an Artswrk user until they sign up:
 * they live in certified_teachers, and certified_teachers.userId is set the
 * moment someone joins Artswrk with the same email.
 */

/**
 * group "certification": a license the teacher earned (Acrobatic Arts, Tap
 * Roots…), shown under Browse Artists → Certified teachers.
 * group "faculty": a studio's verified faculty roster (BDC Faculty), shown
 * under Browse Artists → Master faculty. Same tables, same claim flow.
 */
export const CERT_PROGRAMS = [
  { key: "acrobatic-arts", label: "Acrobatic Arts", affiliation: "Acrobatic Arts", group: "certification" },
  { key: "acrodance-preschool", label: "AcroDance PreSchool", affiliation: "Acrobatic Arts", group: "certification" },
  { key: "aerial-arts", label: "Aerial Arts", affiliation: "Acrobatic Arts", group: "certification" },
  { key: "aca-adjudicator", label: "Adjudicator (ACA)", affiliation: "Acrobatic Arts", group: "certification" },
  { key: "tap-roots", label: "Tap Roots", affiliation: "Tap Roots", group: "certification" },
  { key: "baton-arts", label: "Baton Arts", affiliation: "Acrobatic Arts", group: "certification" },
  { key: "bdc-faculty", label: "BDC Faculty", affiliation: "BDC Faculty", group: "faculty" },
] as const;

export type CertGroup = (typeof CERT_PROGRAMS)[number]["group"];

export function certProgramsInGroup(group: CertGroup): CertProgramKey[] {
  return CERT_PROGRAMS.filter((p) => p.group === group).map((p) => p.key);
}

/** Who sent the teacher here, for the claim page and emails. */
export function certIssuerName(programKeys: readonly string[]): string {
  if (programKeys.includes("bdc-faculty")) return "Broadway Dance Center";
  if (programKeys.some((k) => k === "tap-roots") && !programKeys.some((k) => k !== "tap-roots")) return "Tap Roots";
  return "Acrobatic Arts";
}

export type CertProgramKey = (typeof CERT_PROGRAMS)[number]["key"];

export const CERT_PROGRAM_KEYS = CERT_PROGRAMS.map((p) => p.key) as CertProgramKey[];

export function certProgramLabel(key: string): string {
  return CERT_PROGRAMS.find((p) => p.key === key)?.label ?? key;
}

/** Which certification program a backoffice license type belongs to. */
export function certProgramFromLicenseType(licenseType: string | null | undefined): CertProgramKey {
  const t = (licenseType ?? "").trim().toLowerCase();
  if (t.startsWith("tap roots")) return "tap-roots";
  if (t.startsWith("aca")) return "aca-adjudicator";
  if (t.includes("preschool")) return "acrodance-preschool";
  if (t.startsWith("aerial")) return "aerial-arts";
  if (t.startsWith("baton")) return "baton-arts";
  return "acrobatic-arts";
}

/**
 * License statuses, best first. "Current" means the teacher can teach the
 * program today; every other status still shows on the profile, labelled.
 */
const STATUS_ORDER = [
  "active",
  "first year free",
  "grandfathered",
  "check agreement",
  "min age",
  "expired",
  "cancelled",
] as const;

const CURRENT_STATUSES = new Set(["active", "first year free", "grandfathered"]);

/**
 * Statuses that mean the person never finished certifying. Teachers whose
 * only licenses are in these states are left out of the directory.
 */
const NOT_CERTIFIED_STATUSES = new Set(["exam not passed", "in training", "course upcoming"]);

export function isCurrentLicenseStatus(status: string | null | undefined): boolean {
  return CURRENT_STATUSES.has((status ?? "").trim().toLowerCase());
}

export function isCertifiedLicenseStatus(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s !== "" && !NOT_CERTIFIED_STATUSES.has(s);
}

/** Lower is better. Unknown statuses sort after every known one. */
export function licenseStatusRank(status: string | null | undefined): number {
  const i = STATUS_ORDER.indexOf((status ?? "").trim().toLowerCase() as (typeof STATUS_ORDER)[number]);
  return i === -1 ? STATUS_ORDER.length : i;
}

/** What studios read on the pill. */
export function licenseStatusLabel(status: string | null | undefined): string {
  const s = (status ?? "").trim().toLowerCase();
  if (CURRENT_STATUSES.has(s)) return "Current";
  if (s === "expired") return "Expired";
  if (s === "cancelled") return "Cancelled";
  if (s === "check agreement" || s === "min age") return "Pending";
  return "Not current";
}

/** Badge artwork for a license, under /certified/. */
export function certBadge(
  program: string,
  course: string | null | undefined,
): { img: string; alt: string } | { chip: string } {
  const k = (course ?? "").toLowerCase();
  switch (program) {
    case "acrobatic-arts":
      return /two|module 2/.test(k)
        ? { img: "/certified/aa-module-2.png", alt: "Acrobatic Arts Certified Teacher, Module 2" }
        : { img: "/certified/aa-module-1.png", alt: "Acrobatic Arts Certified Teacher" };
    case "aca-adjudicator":
      return { img: "/certified/aa-adjudicator.png", alt: "Acrobatic Arts Certified Adjudicator" };
    case "tap-roots":
      return { img: "/certified/tap-roots.png", alt: "Tap Roots Certified Teacher" };
    case "aerial-arts":
      if (k.includes("hand bal")) return { img: "/certified/aa-hand-balancing.png", alt: "Aerial Arts Hand Balancing" };
      if (k.includes("hoop")) return { img: "/certified/aa-hoop-theory.png", alt: "Aerial Arts Hoop Theory" };
      if (k.includes("silk")) return { chip: "Aerial Silks" };
      return { chip: "Aerial Arts" };
    case "bdc-faculty":
      return { img: "/certified/bdc-faculty.png", alt: "Broadway Dance Center Faculty" };
    default:
      return { chip: certProgramLabel(program) };
  }
}

/**
 * How a teacher's name shows before they claim their profile: first name and
 * last initial, the same way Browse Artists shows members.
 */
export function certPublicName(firstName: string | null | undefined, lastName: string | null | undefined): string {
  const f = (firstName ?? "").trim();
  const l = (lastName ?? "").trim();
  if (f && l) return `${f} ${l[0].toUpperCase()}.`;
  return f || l || "Certified teacher";
}

export function normalizeCertEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

/**
 * Browse Artists collections. Affiliations have no type column, so they are
 * sorted by name: faculty rosters, certification programs, and everything
 * else (universities, conservatories, training programs) is a school.
 */
const FACULTY_AFFILIATION = /(faculty|\bsteps\b|wrk experience)/i;
const CERT_AFFILIATION = /^(acrobatic arts|tap roots)$/i;

export type ArtistCollection = "schools" | "faculty";

export function affiliationCollection(display: string | null | undefined): ArtistCollection | "certification" {
  const d = (display ?? "").trim();
  if (CERT_AFFILIATION.test(d)) return "certification";
  if (FACULTY_AFFILIATION.test(d)) return "faculty";
  return "schools";
}

/** Pricing for messaging one artist without a subscription. */
export const ARTIST_UNLOCK_PRICE_CENTS = 4000;
export const ARTIST_UNLOCK_PRICE_LABEL = "$40";
