// Shared site footer, used on every public page.
// Originally lived inside pages/Home.tsx; moved here so all pages match.

const MUTED = "#737373";
const FAINT = "#9E9E9E";
const SECTION = "mx-auto w-full max-w-[1200px]";

const LINKS = [
  { label: "Terms", href: "/terms" },
  { label: "Privacy", href: "/privacy-policy" },
  { label: "Contact", href: "mailto:contact@artswrk.com" },
];

export default function Footer() {
  return (
    <footer className="bg-white" style={{ borderTop: "1px solid rgba(14,14,23,0.08)" }}>
      <div
        className={`${SECTION} flex flex-wrap items-center justify-between gap-6`}
        style={{ padding: "40px clamp(20px,4vw,32px) 20px" }}
      >
        <a href="/" aria-label="Artswrk home">
          <img
            src="/manus-storage/artswrk-orange-source_39ee837b.png"
            alt="Artswrk"
            className="h-8 w-auto object-contain"
          />
        </a>
      </div>
      <div
        className={`${SECTION} flex flex-wrap items-center justify-between gap-5`}
        style={{ padding: "16px clamp(20px,4vw,32px) 44px", borderTop: "1px solid rgba(14,14,23,0.06)" }}
      >
        <div className="text-[13px]" style={{ color: FAINT }}>
          © {new Date().getFullYear()} Artswrk Inc. All rights reserved.
        </div>
        <div className="flex gap-[22px] text-[13px]">
          {LINKS.map((l) => (
            <a key={l.label} href={l.href} style={{ color: MUTED }}>
              {l.label}
            </a>
          ))}
        </div>
      </div>
    </footer>
  );
}
