import HirerLandingPage, { type HirerLandingConfig } from "@/components/HirerLandingPage";

const CONFIG: HirerLandingConfig = {
  eyebrow: "For Music Schools",
  headline: "Hire Music Teachers on",
  subhead: "Find voice, piano, guitar, drum and strings teachers near you.",
  formTitle: "Post Your School Job",
  businessType: "Music School",
  tickerLabel: "Join 70+ Music Schools Nationwide Hiring on Artswrk",
  tickerNames: [
    "School of Rock", "Fretboard Academy", "Harmony Music School", "Note-Worthy Academy",
    "Crescendo Music", "Forte Music School", "Melody Lane", "Rhythm & Keys",
  ],
  rolesHeading: "Hire Music Teachers for…",
  roles: [
    { emoji: "🎤", label: "Voice Teachers", desc: "Vocal instructors for students of all ages, levels, and styles." },
    { emoji: "🎹", label: "Piano Teachers", desc: "Experienced piano instructors for all skill levels." },
    { emoji: "🎸", label: "Guitar Teachers", desc: "Guitar teachers for acoustic, electric, and bass." },
    { emoji: "🥁", label: "Percussion Teachers", desc: "Drum and percussion instructors." },
    { emoji: "🎷", label: "Saxophone Teachers", desc: "Woodwind and saxophone specialists." },
    { emoji: "🎻", label: "Strings Teachers", desc: "Violin, viola, cello, and bass teachers." },
  ],
  howEyebrow: "For Music Schools",
  boardOrg: "Your Music School",
  boardJobs: ["Piano Teacher (Weekly)", "Voice Coach", "Guitar Sub (Sat 10am)", "Drum Instructor"],
  boardRole: "Music Teacher",
  faqs: [
    { q: "Are there fees to hire on Artswrk?", a: "It is free to post unlimited jobs on Artswrk. We want you to receive as many candidates as possible! To unlock their applications, you can either do a one-time job unlock or subscribe for unlimited access." },
    { q: "How do payments work?", a: "Artswrk works with your business. You can pay artists directly through Artswrk with seamless digital payment links, or you can process payment through your regular payroll." },
    { q: "Do I have to provide tax documentation?", a: "If payment is processed through Artswrk, our partner Stripe Connect handles 1099-NEC tax documentation for eligible artists according to latest IRS guidelines. If payment is processed through your regular payroll, eligible tax documentation will come from your business." },
    { q: "Who are the Artswrk artists?", a: "Artswrk artists are vetted professional music teachers, vocal coaches, and performers across the country." },
  ],
  ctaHeading: "Ready to hire your next music teacher?",
  ctaSub: "Join 70+ music schools already hiring on Artswrk.",
};

export default function MusicSchools() {
  return <HirerLandingPage config={CONFIG} />;
}
