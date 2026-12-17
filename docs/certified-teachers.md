# Certified teacher directory

Studios can browse every teacher certified through Acrobatic Arts, Aerial Arts
and Tap Roots at **/app/certified-teachers**, whether or not the teacher has
joined Artswrk. It's built from the prototype at
https://claude.ai/artifact/6tcoPgV62bj8mbi3QQpuWK.

## How it works

- Teachers live in `certified_teachers` (+ `certified_licenses`,
  `certified_courses`), **not** in `users`. Unclaimed teachers get no email,
  no job alerts, and don't count as artists.
- Studios see first name + last initial, town, badges, license status and
  completed training. Email, phone and age are never sent to the browser.
- Current licenses (Active, First year free, Grandfathered) are listed first.
  Expired and cancelled licenses still show, labelled. People whose only
  records are "Exam not passed", "In Training" or "Course upcoming" are left
  out.
- When someone joins Artswrk (sign-up, client onboarding, or admin "create
  artist") with the same email, the profile is claimed and the account is
  tagged with the Acrobatic Arts / Tap Roots affiliation, so they also show
  under that filter on Browse Artists.
- Admins can hide a teacher (removal request) from their directory profile.
  A refresh never un-hides them.
- Artists can't open the directory; studios and admins can.

## Loading or refreshing the data

1. Apply the migration once:
   `node scripts/apply-migration-0059.mjs drizzle/0061_certified_teachers.sql --write`
2. Put the export JSON on the server (never in this repo), then dry-run:
   `npx tsx scripts/import-certified-teachers.ts /path/certified-teachers.json`
3. If the counts look right, apply:
   `npx tsx scripts/import-certified-teachers.ts /path/certified-teachers.json --write`

Re-running is safe: each teacher's licenses and courses are replaced with the
file's, admin-hidden teachers stay hidden, and claimed profiles stay linked.


## Dec 17, 2026: claim flow, BDC Faculty, $40 unlock

- **Pricing (per Mandy):** browsing is free for every studio. Message needs Premium or a $40 one-time unlock for one artist (`artist_unlocks`, Stripe checkout type `artist_unlock`). Invite to a Job is free.
- **Browse Artists sidebar:** All artists, Certified teachers, Schools (`/app/schools`), Master faculty (`/app/master-faculty`).
- **BDC Faculty** is a program in group `faculty`, loaded by `scripts/import-bdc-faculty.ts` from the opt-in form. Bios and headshots are read from each BDC Faculty page. Rate, travel and booking preference are saved in `privateNotes` (team only, never public).
- **Curated review:** faculty reach studios only after Admin › Invite queue › Approve. The team sends invites by hand (Copy invite), then marks them invited.
- **Claim:** `/claim/:token` → set password → photo → roles → live. It fills only empty profile fields and delivers held studio messages into Messages.
- **Emails to people who never signed up** (studio outreach) stay off until `CERTIFIED_OUTREACH_EMAILS=true`.

Deploy order: migration 0061, then 0062. Then dry-run both imports, review the output, and run with `--write`.
