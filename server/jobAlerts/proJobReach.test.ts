/**
 * PRO JOBS REACH EVERYONE WHO HASN'T OPTED OUT
 * ─────────────────────────────────────────────────────────────────────────────
 * Changed 2026-11-30 at Ramita's instruction. Two separate things had to give,
 * and a regression in EITHER one silently shrinks the audience back:
 *
 *   1. matching — a PRO job gets no service-type test and no distance test,
 *      even when it HAS a service type mapped. Previously only unmapped PRO
 *      jobs went broad, so mapping a job quietly narrowed its reach.
 *   2. the digest gate — a PRO job triggers an email by itself. Previously it
 *      was content only, so an artist with no regular-job match that day got
 *      nothing and never saw the PRO job at all.
 *
 * The flip side, and the reason these tests lean on the opt-out filters: with
 * both of those gone, eligibility is the ONLY thing between a PRO job and the
 * entire artist list. So the opt-out clauses are asserted explicitly rather
 * than trusted — dropping one would mail every artist who ever unsubscribed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const sql: string[] = [];
/** Artists the matching query "finds". Opt-out filtering is SQL's job, asserted below. */
let roster: any[] = [];
/** Pending PRO jobs the digest loads. */
let proRows: any[] = [];
/** Pending regular jobs the digest loads. */
let jobRows: any[] = [];
/** app_settings.pro_alerts_audience. "" means the row is absent. */
let audienceSetting = "";

vi.mock("../db", () => ({
  getDb: async () => ({
    execute: async (q: string) => {
      sql.push(q);
      if (q.includes("pro_alerts_audience")) {
        return [audienceSetting ? [{ settingValue: audienceSetting }] : []];
      }
      if (q.includes("FROM users u")) return [roster];
      if (q.includes("FROM premium_jobs p")) return [proRows];
      if (q.includes("FROM jobs j")) return [jobRows];
      return [[]];
    },
  }),
}));

vi.mock("../email", () => ({
  sendHtmlEmail: vi.fn(async () => ({ ok: true, messageId: "mid" })),
  ASM_GROUP_JOB_ALERTS: 33079,
}));

vi.mock("./safety", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./safety")>();
  return { ...actual, loadSendPolicy: async () => ({ enabled: true, allowlist: [], reason: "test" }) };
});

import { findMatchingArtists, type JobForMatching } from "./matching";
import { runDigest } from "./digest";

const BROOKLYN = { lat: 40.6782, lng: -73.9442 };

const artist = (id: number, over: Partial<Record<string, unknown>> = {}) => ({
  id, email: `a${id}@example.com`, firstName: `A${id}`, name: `A${id} Last`,
  planTier: "artist_free", artswrkPro: 0,
  locationLat: BROOKLYN.lat, locationLng: BROOKLYN.lng, ...over,
});

const proJob = (over: Partial<JobForMatching> = {}): JobForMatching => ({
  id: 9001, isPremium: true, masterServiceTypeId: null,
  lat: null, lng: null, isRemote: true, ownerUserId: null, ...over,
});

const regularJob = (over: Partial<JobForMatching> = {}): JobForMatching => ({
  id: 7001, isPremium: false, masterServiceTypeId: "svc-sub-teacher",
  lat: BROOKLYN.lat, lng: BROOKLYN.lng, isRemote: false, ownerUserId: null, ...over,
});

const matchQuery = () => sql.find((q) => q.includes("FROM users u"))!;

/** The warm-list clause, identifiable by its own `w` alias so it can't be
 *  confused with the already-sent exclusion, which also reads email_send_log. */
const WARM_CLAUSE = "w.userId = u.id AND w.status = 'sent'";

beforeEach(() => {
  sql.length = 0;
  roster = [artist(1), artist(2)];
  proRows = [];
  jobRows = [];
  audienceSetting = "";
});

describe("a PRO job is matched broadly whether or not it has a service type", () => {
  it("applies no service-type filter to a MAPPED PRO job", async () => {
    const { mode } = await findMatchingArtists(proJob({ masterServiceTypeId: "svc-gift-officer" }));
    expect(mode).toBe("broad");
    expect(matchQuery()).not.toContain("JSON_CONTAINS");
    // The id must not reach the query by any other route either.
    expect(matchQuery()).not.toContain("svc-gift-officer");
  });

  it("applies no DISTANCE filter to a PRO job that has real coordinates", async () => {
    const { artists, mode } = await findMatchingArtists(
      proJob({ masterServiceTypeId: "svc-gift-officer", lat: 34.0522, lng: -118.2437, isRemote: false })
    );
    expect(mode).toBe("broad");
    expect(matchQuery()).not.toContain("BETWEEN");
    // A Brooklyn artist still matches an LA PRO job, and carries no distance.
    expect(artists.map((a) => a.userId)).toEqual([1, 2]);
    expect(artists.every((a) => a.distance === null)).toBe(true);
  });

  it("still keeps an unmapped PRO job broad", async () => {
    const { mode } = await findMatchingArtists(proJob());
    expect(mode).toBe("broad");
    expect(matchQuery()).not.toContain("JSON_CONTAINS");
  });
});

describe("regular jobs are untouched by the change", () => {
  it("filters a regular job on BOTH service type and distance", async () => {
    const { mode } = await findMatchingArtists(regularJob());
    expect(mode).toBe("targeted");
    expect(matchQuery()).toContain("JSON_CONTAINS");
    expect(matchQuery()).toContain("BETWEEN");
  });

  it("broadcasts nothing when a regular job has no service type", async () => {
    const { artists } = await findMatchingArtists(regularJob({ masterServiceTypeId: null }));
    expect(artists).toEqual([]);
    // It must not even reach the database, let alone match the whole roster.
    expect(sql.filter((q) => q.includes("FROM users u"))).toHaveLength(0);
  });
});

describe("opt-outs are the only thing left holding a PRO job back", () => {
  it("excludes everyone who turned job emails off, by any of the three routes", async () => {
    await findMatchingArtists(proJob());
    const q = matchQuery();
    // Per-user setting, defaulting to opted-in.
    expect(q).toContain("COALESCE(s.jobEmailsEnabled, 1) = 1");
    // The legacy Bubble-era flag, which is still authoritative.
    expect(q).toContain("COALESCE(u.unsubscribe, 0) = 0");
    // One-click unsubscribes and provider bounce/complaint events.
    expect(q).toContain("FROM email_suppressions e WHERE e.email = LOWER(u.email)");
  });

  it("still restricts to artists who have an email address", async () => {
    await findMatchingArtists(proJob());
    expect(matchQuery()).toContain("u.userRole = 'Artist'");
    expect(matchQuery()).toContain("u.email IS NOT NULL");
  });

  it("still excludes the poster, past applicants and anyone already sent it", async () => {
    await findMatchingArtists(proJob({ ownerUserId: 42 }));
    const q = matchQuery();
    expect(q).toContain("u.id <> 42");
    expect(q).toContain("premium_job_interested_artists");
    expect(q).toContain("l.premiumJobId = 9001");
  });
});

describe("the digest send gate", () => {
  const pending = {
    id: 9001, serviceType: "Major Gift Officer", slug: "major-gift-officer",
    company: "Ballet Co", description: "A long-term institutional role.",
    location: "Boston, MA", locationLat: null, locationLng: null,
    budget: "$90k", workFromAnywhere: 1, masterServiceTypeId: null, createdByUserId: null,
  };

  it("sends on a PRO job alone, with no regular match anywhere", async () => {
    proRows = [pending];
    const r = await runDigest({ dryRun: true });

    expect(r.pendingProJobs).toBe(1);
    // The whole point: before this change recipients was 0 here.
    expect(r.recipients).toBe(2);
    expect(r.plan.map((p) => p.email)).toEqual(["a1@example.com", "a2@example.com"]);
    expect(r.plan.every((p) => p.jobs === 0 && p.pro === 1)).toBe(true);
    expect(r.plan.every((p) => p.willSend)).toBe(true);
  });

  it("uses the PRO template, not a digest claiming zero jobs nearby", async () => {
    proRows = [pending];
    const r = await runDigest({ dryRun: true });
    expect(r.plan[0].subject).toBe("Artswrk: 1 new PRO job this week");
    expect(r.samples?.[0].html).toContain("New PRO Jobs");
  });

  it("sends nothing at all when there is nothing pending", async () => {
    const r = await runDigest({ dryRun: true });
    expect(r.recipients).toBe(0);
    expect(r.plan).toEqual([]);
  });

  it("gives a PRO-only email the roomier 10-item cap", async () => {
    proRows = Array.from({ length: 12 }, (_, i) => ({ ...pending, id: 9100 + i }));
    const r = await runDigest({ dryRun: true });
    expect(r.plan[0].pro).toBe(12);
    // Shown is capped even though the bucket holds all 12.
    expect(r.plan[0].subject).toBe("Artswrk: 10 new PRO jobs this week");
  });
});

describe("the warm-list cap on PRO reach", () => {
  it("defaults to proven-deliverable only when the setting row is absent", async () => {
    audienceSetting = "";
    await findMatchingArtists(proJob());
    expect(matchQuery()).toContain(WARM_CLAUSE);
  });

  it("opens up to the whole list when set to 'all'", async () => {
    audienceSetting = "all";
    await findMatchingArtists(proJob());
    expect(matchQuery()).not.toContain(WARM_CLAUSE);
  });

  it("falls back to proven on an unrecognised value rather than mailing everyone", async () => {
    audienceSetting = "everyone-please";
    await findMatchingArtists(proJob());
    expect(matchQuery()).toContain(WARM_CLAUSE);
  });

  it("never caps a regular targeted job — that is what warms an address up", async () => {
    audienceSetting = "";
    await findMatchingArtists(regularJob());
    expect(matchQuery()).not.toContain(WARM_CLAUSE);
  });

  it("honours an audience passed in, without reading the setting again", async () => {
    audienceSetting = "";
    await findMatchingArtists(proJob(), { proAudience: "all" });
    expect(matchQuery()).not.toContain(WARM_CLAUSE);
    expect(sql.filter((q) => q.includes("pro_alerts_audience"))).toHaveLength(0);
  });

  it("applies the cap through a real digest run, reading the setting once", async () => {
    proRows = [{
      id: 9001, serviceType: "Major Gift Officer", slug: "s", company: "Ballet Co",
      description: "d", location: "Boston, MA", locationLat: null, locationLng: null,
      budget: null, workFromAnywhere: 1, masterServiceTypeId: null, createdByUserId: null,
    }];
    const r = await runDigest({ dryRun: true });

    expect(r.proAudience).toBe("proven");
    expect(matchQuery()).toContain(WARM_CLAUSE);
    // One settings read for the whole batch, not one per job.
    expect(sql.filter((q) => q.includes("pro_alerts_audience"))).toHaveLength(1);
  });
});
