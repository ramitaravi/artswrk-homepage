import { describe, expect, it } from "vitest";
import { parseBdcFacultyBio } from "./bdcFacultyPage";

// Trimmed from broadwaydancecenter.com/faculty/bo-belza (Dec 2026).
const PAGE = `<div class="block block-layout-builder block-field-blocknodebdc-facultybody">
  <h2>Teacher Bio</h2>
  <div class="clearfix text-formatted field field--name-body field--type-text-with-summary field--label-hidden field__item"><div class="readmore-summary">
  <p><strong>Bo Belza </strong>is a Jersey born native.</p><span>...<a href="https://broadwaydancecenter.com/faculty/bo-belza" class="readless-link readmore-link">Read more</a></span>
</div>
<div class="readmore-text">
  <p><strong>Bo Belza </strong>is a Jersey born native.</p>\r\n\r\n<p>He is now the artistic director of his own company, <strong>BOLD </strong>- friends &amp; dancers he&#39;s met.</p>
 <a href="https://broadwaydancecenter.com/faculty/bo-belza" class="readless-link">Read less</a>
</div>
</div>
  </div>
<div class="block block-layout-builder block-field-blocknodebdc-facultyfield-faculty-videos">`;

describe("parseBdcFacultyBio", () => {
  it("takes the full text, not the teaser, without tags or Read more/less", () => {
    expect(parseBdcFacultyBio(PAGE)).toBe(
      "Bo Belza is a Jersey born native.\n\nHe is now the artistic director of his own company, BOLD - friends & dancers he's met.",
    );
  });
  it("drops a repeated first paragraph", () => {
    const dup = PAGE.replace("<p>He is", "<p><strong>Bo Belza </strong>is a Jersey born native.</p><p>He is");
    expect(parseBdcFacultyBio(dup)?.split("\n\n").length).toBe(2);
  });
  it("stops at a paragraph boundary under the cap", () => {
    expect(parseBdcFacultyBio(PAGE, 40)).toBe("Bo Belza is a Jersey born native.");
  });
  it("returns null when there's no bio", () => {
    expect(parseBdcFacultyBio("<html></html>")).toBeNull();
  });
});
