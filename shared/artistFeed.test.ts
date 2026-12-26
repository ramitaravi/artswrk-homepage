import { describe, expect, it } from "vitest";
import { competitionTopUp, isCompetitionJob, MAX_COMPETITION_JOBS, spreadByCompany, visibleProJob } from "./artistFeed";

const job = (id: number, company: string | null, category: string | null = "Dance Competition") => ({ id, company, category });

describe("competitionTopUp", () => {
  const pro = [job(1, "Shine"), job(2, "Shine"), job(3, "Journey"), job(4, "Magazine", null), job(5, "KAOS", "Dance Convention")];

  it("fills the feed when there are 0 to 4 local jobs", () => {
    expect(competitionTopUp(pro, 0).map((j) => j.id)).toEqual([1, 3, 2]);
    expect(competitionTopUp(pro, 4)).toHaveLength(3);
  });
  it("adds nothing at 5 or more local jobs", () => {
    expect(competitionTopUp(pro, 5)).toEqual([]);
  });
  it("skips jobs already on the page", () => {
    expect(competitionTopUp(pro, 0, new Set([1, 3])).map((j) => j.id)).toEqual([2]);
  });
  it("caps the list", () => {
    expect(competitionTopUp(Array.from({ length: 40 }, (_, i) => job(i, `Co ${i}`)), 0)).toHaveLength(MAX_COMPETITION_JOBS);
  });
});

describe("isCompetitionJob", () => {
  it("matches the free-text category variants only", () => {
    expect(isCompetitionJob({ category: "Dance Competition & Convention" })).toBe(true);
    expect(isCompetitionJob({ category: "Dance Convention" })).toBe(false);
    expect(isCompetitionJob({ category: null })).toBe(false);
  });
});

describe("spreadByCompany", () => {
  it("shows every brand once before repeating one, and keeps every job", () => {
    const out = spreadByCompany([job(1, "A"), job(2, "a "), job(3, "A"), job(4, "B"), job(5, null), job(6, null)]);
    expect(out.map((j) => j.id)).toEqual([1, 4, 5, 6, 2, 3]);
  });
});

describe("visibleProJob", () => {
  const full = { id: 1, company: "Shine", logo: "x.png", budget: "$400/day", description: "Email hire@shine.com" };

  it("returns everything to PRO artists", () => {
    expect(visibleProJob(full, { signedIn: true, isPro: true })).toEqual(full);
  });
  it("shows the brand but not pay or description to signed-in non-PRO artists", () => {
    expect(visibleProJob(full, { signedIn: true, isPro: false })).toEqual({ ...full, budget: null, description: null, locked: true });
  });
  it("hides the brand from logged-out visitors", () => {
    expect(visibleProJob(full, { signedIn: false, isPro: false })).toMatchObject({ company: null, logo: null, budget: null, description: null });
  });
});
