import HirerLandingPage, { type HirerLandingConfig } from "@/components/HirerLandingPage";

const CONFIG: HirerLandingConfig = {
  eyebrow: "For Dance Studios",
  headline: "Hire Dance Teachers on",
  subhead: "Find weekly teachers, last-minute subs, guest artists and choreographers near you.",
  formTitle: "Post Your Studio Job",
  businessType: "Dance Studio",
  tickerLabel: "Join 500+ Studios Nationwide Hiring on Artswrk",
  tickerNames: [
    "Broadway Dance Center", "Steps on Broadway", "Peridance", "Alvin Ailey",
    "The Ailey School", "Dance New Amsterdam", "Gibney Dance", "Mark Morris Dance Group",
  ],
  rolesHeading: "Hire Dance Teachers for…",
  roles: [
    { emoji: "📆", label: "Weekly Classes", desc: "Hire for part-time or full-time roles at your studio." },
    { emoji: "💬", label: "Substitute Teaching", desc: "Find reliable subs on short notice." },
    { emoji: "⭐️", label: "Guest Classes", desc: "Bring in guest instructors for special workshops." },
    { emoji: "🩰", label: "Private Lessons", desc: "Connect students with private instructors." },
    { emoji: "🏆", label: "Competition Choreography", desc: "Hire choreographers for your competition teams." },
    { emoji: "🎤", label: "Dance Judges", desc: "Find qualified judges for your studio showcases." },
  ],
  rolesImage: {
    src: "https://d2xsxph8kpxj0f.cloudfront.net/310519663410355144/AyEgFhxRkEopXHz25XyihS/artist-strip-1-aY8po4fr7wkR7kHuYcLRjW.webp",
    alt: "Dance teachers in the studio",
  },
  howEyebrow: "For Studios",
  boardOrg: "Your Dance Studio",
  boardJobs: ["Weekly Ballet Teacher", "Sub: Hip Hop (Tue 5pm)", "Guest Jazz Workshop", "Competition Choreographer"],
  boardRole: "Dance Teacher",
  faqs: [
    { q: "Are there fees to hire on Artswrk?", a: "It is free to post unlimited jobs on Artswrk. We want you to receive as many candidates as possible! To unlock their applications, you can either do a one-time job unlock or subscribe for unlimited access." },
    { q: "How do payments work?", a: "Artswrk works with your business. You can pay artists directly through Artswrk with seamless digital payment links, or you can process payment through your regular payroll." },
    { q: "Do I have to provide tax documentation?", a: "If payment is processed through Artswrk, our partner Stripe Connect handles 1099-NEC tax documentation for eligible artists according to latest IRS guidelines. If payment is processed through your regular payroll, eligible tax documentation will come from your business." },
    { q: "Who are the Artswrk artists?", a: "Artswrk artists are vetted professional dance teachers, choreographers, judges, and performers across the country." },
  ],
  ctaHeading: "Ready to hire your next dance teacher?",
  ctaSub: "Join 500+ studios already hiring on Artswrk.",
};

export default function DanceStudios() {
  return <HirerLandingPage config={CONFIG} />;
}
