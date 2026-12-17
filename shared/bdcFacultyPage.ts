/**
 * Read a teacher's bio from their broadwaydancecenter.com/faculty/<slug>
 * page. The body field holds a short teaser ("…Read more") followed by the
 * full text in .readmore-text; short bios have no teaser. Plain text out,
 * paragraphs separated by a blank line, capped at a paragraph boundary.
 */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201d", ldquo: "\u201c", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026" };

function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

export function parseBdcFacultyBio(html: string, maxChars = 1800): string | null {
  const start = html.indexOf("field--name-body");
  if (start === -1) return null;
  let seg = html.slice(start);
  const end = seg.search(/<div class="block block-layout-builder/);
  if (end > 0) seg = seg.slice(0, end);
  const full = seg.indexOf("readmore-text");
  if (full !== -1) seg = seg.slice(full);
  const paras = Array.from(seg.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi))
    .map((m) => decode(m[1].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim())
    .filter((p) => p && !/^read (more|less)$/i.test(p));
  const out: string[] = [];
  for (const p of paras) {
    if (out.includes(p)) continue;
    if (out.length && [...out, p].join("\n\n").length > maxChars) break;
    out.push(p);
  }
  return out.length ? out.join("\n\n") : null;
}
