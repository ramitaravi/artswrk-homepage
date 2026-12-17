import { describe, expect, it } from "vitest";
import {
  certBadge,
  certProgramFromLicenseType,
  certPublicName,
  isCertifiedLicenseStatus,
  isCurrentLicenseStatus,
  licenseStatusLabel,
  licenseStatusRank,
  normalizeCertEmail,
} from "./certified";

describe("certified teacher rules", () => {
  it("maps backoffice license types to programs", () => {
    expect(certProgramFromLicenseType("Acrobatic Arts Teacher License")).toBe("acrobatic-arts");
    expect(certProgramFromLicenseType("AcroDance PreSchool Arts Teacher License")).toBe("acrodance-preschool");
    expect(certProgramFromLicenseType("Aerial Arts Teacher License")).toBe("aerial-arts");
    expect(certProgramFromLicenseType("ACA certification")).toBe("aca-adjudicator");
    expect(certProgramFromLicenseType("Tap Roots Teacher License")).toBe("tap-roots");
    expect(certProgramFromLicenseType("Baton Arts Teacher License")).toBe("baton-arts");
    expect(certProgramFromLicenseType(null)).toBe("acrobatic-arts");
  });

  it("treats Active, First year free and Grandfathered as current", () => {
    for (const s of ["Active", "first year free", " Grandfathered "]) expect(isCurrentLicenseStatus(s)).toBe(true);
    for (const s of ["Expired", "Cancelled", "Check agreement", "Min Age", "", null]) expect(isCurrentLicenseStatus(s)).toBe(false);
  });

  it("keeps expired licenses but drops people who never certified", () => {
    expect(isCertifiedLicenseStatus("Expired")).toBe(true);
    expect(isCertifiedLicenseStatus("Cancelled")).toBe(true);
    for (const s of ["Exam not passed", "In Training", "Course upcoming", "", undefined]) {
      expect(isCertifiedLicenseStatus(s)).toBe(false);
    }
  });

  it("ranks current licenses ahead of expired ones", () => {
    expect(licenseStatusRank("Active")).toBeLessThan(licenseStatusRank("Expired"));
    expect(licenseStatusRank("Grandfathered")).toBeLessThan(licenseStatusRank("Cancelled"));
    expect(licenseStatusRank("Something new")).toBeGreaterThan(licenseStatusRank("Cancelled"));
  });

  it("labels statuses for studios", () => {
    expect(licenseStatusLabel("Grandfathered")).toBe("Current");
    expect(licenseStatusLabel("Expired")).toBe("Expired");
    expect(licenseStatusLabel("Cancelled")).toBe("Cancelled");
    expect(licenseStatusLabel("Check agreement")).toBe("Pending");
  });

  it("shows only first name and last initial before a profile is claimed", () => {
    expect(certPublicName("Jordan", "rivera")).toBe("Jordan R.");
    expect(certPublicName("Sam", "")).toBe("Sam");
    expect(certPublicName(null, null)).toBe("Certified teacher");
  });

  it("picks the right badge", () => {
    expect(certBadge("acrobatic-arts", "Module Two - In person")).toMatchObject({ img: "/certified/aa-module-2.png" });
    expect(certBadge("acrobatic-arts", "Module One - LIVE Online!")).toMatchObject({ img: "/certified/aa-module-1.png" });
    expect(certBadge("aerial-arts", "HOOP Theory LIVE Online")).toMatchObject({ img: "/certified/aa-hoop-theory.png" });
    expect(certBadge("aerial-arts", "SILKS Theory LIVE Online")).toEqual({ chip: "Aerial Silks" });
    expect(certBadge("tap-roots", null)).toMatchObject({ img: "/certified/tap-roots.png" });
  });

  it("normalizes emails for matching", () => {
    expect(normalizeCertEmail("  Hello@Example-Studio.com ")).toBe("hello@example-studio.com");
  });
});

import { affiliationCollection, certIssuerName, certProgramsInGroup } from "./certified";

describe("collections and faculty", () => {
  it("sorts affiliations into Schools, Master faculty and certifications", () => {
    expect(affiliationCollection("NYU Tisch")).toBe("schools");
    expect(affiliationCollection("BDC")).toBe("schools"); // student/alumni tag, not faculty
    expect(affiliationCollection("BDC Faculty")).toBe("faculty");
    expect(affiliationCollection("Steps on Broadway")).toBe("faculty");
    expect(affiliationCollection("Acrobatic Arts")).toBe("certification");
  });
  it("keeps BDC Faculty out of the certification group", () => {
    expect(certProgramsInGroup("faculty")).toEqual(["bdc-faculty"]);
    expect(certProgramsInGroup("certification")).not.toContain("bdc-faculty");
  });
  it("names who sent the invite", () => {
    expect(certIssuerName(["bdc-faculty", "acrobatic-arts"])).toBe("Broadway Dance Center");
    expect(certIssuerName(["tap-roots"])).toBe("Tap Roots");
    expect(certIssuerName(["acrobatic-arts", "tap-roots"])).toBe("Acrobatic Arts");
  });
});
