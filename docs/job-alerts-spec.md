# Job Alert Emails — matching rules and build plan

Status as of **2026-11-30**. This is the document to argue with; the code is
built to match it. Supersedes the PRO-jobs handling in
`artswrk-job-emails-spec.md` v2 (see [Change log](#change-log)).

---

## 1. The rule, in one sentence

> **Every PRO job goes to every artist who has not opted out. A regular job
> goes only to the artists it targets — right service type, within 50 miles.**

Everything below is detail on those two clauses.

---

## 2. Definitions

Terms are used exactly as defined here for the rest of the document.

### 2.1 Eligible

An artist is **eligible** for a given job when *all* of these hold. This is the
floor — nothing reaches an ineligible artist by any path.

| # | Condition | Source |
|---|---|---|
| E1 | Has a non-empty email address | `users.email` |
| E2 | Job alerts are on | `user_notification_settings.jobEmailsEnabled` |
| E3 | Not on the suppression list | `email_suppressions` (scope `global` or `job_alerts`) |
| E4 | Is not the person who posted the job | `jobs.clientUserId` / `premium_jobs.createdByUserId` |
| E5 | Has not already applied to it | `interested_artists` / `premium_job_interested_artists` |
| E6 | Has not already been sent it | `email_send_log` |

E6 is what makes every rule below idempotent: an artist sees any given job in
at most one email, ever, across both send paths.

### 2.2 Targeted match

An eligible artist is a **targeted match** for a job when *both* hold:

- **Service type** — the job's `masterServiceTypeId` is in the artist's enabled
  service types (`user_notification_settings.serviceTypes`).
- **Distance** — the job is within **50 miles** of the artist's home base.
  - Job has no coordinates, or `workFromAnywhere` → treated as remote, distance
    test skipped, service type alone decides.
  - **Artist** has no coordinates → not a match. (After the 2026-08-29 backfill
    this is only the 887 artists with no location text at all.)

### 2.3 Broad reach

Every eligible artist has **broad reach** to **every** PRO job. No service-type
test, no distance test — eligibility alone decides. This is the reach the
Bubble-era system had.

Broad reach applies to **PRO jobs only**, mapped or not. A regular job with no
service type is still never broadcast; that is a data error, and posting
requires a type.

Until 2026-11-30 broad reach applied only to PRO jobs with **no**
`masterServiceTypeId`, which meant filling that field in *narrowed* the job's
audience — the opposite of what anyone completing the form would expect, and
the reason 34 mapped PRO jobs were reaching far fewer artists than the
unmapped ones beside them.

### 2.4 The warm-list cap

Broad reach is then capped by `app_settings.pro_alerts_audience`:

| Value | PRO jobs reach |
|---|---|
| `proven` (default, and the value when the row is absent) | only artists with a `sent` row in `email_send_log` |
| `all` | every eligible artist |

Chosen by Ramita on 2026-11-30. 2,940 of the 6,526 eligible addresses had never
been successfully emailed — 2,913 migrated from Bubble, and 2,273 of those on
gmail.com. If a tenth are dead, mailing all of them in one run is a ~3-4%
bounce rate, above the 2-3% where Gmail begins throttling, and a throttled
domain delays booking confirmations and invoices as well as job alerts.

The cap applies to **broad reach only**. Regular targeted jobs are exempt: they
reach a few hundred artists at most, which is how a cold address gets warmed
safely in the first place.

Defaults are fail-safe — an absent row, an unrecognised value or a database
error all read as `proven`. Opening up has to be deliberate, like the master
switch, and there is a toggle for it beside that switch in Admin → Emails.

---

## 3. The send gate

Per artist, per digest run:

```
targeted = matched regular jobs — right service type AND within 50 miles
pro      = EVERY pending PRO job the artist is eligible for

SEND the digest  IF  targeted is non-empty  OR  pro is non-empty

SEND NOTHING     IF  both are empty
```

**A PRO job is a trigger in its own right.** Changed 2026-11-30 on Ramita's
instruction. It used to be content only — it rode along inside a digest that a
targeted regular-job match had already earned, and an artist with a quiet day
heard nothing and never saw the PRO job at all.

The cost of dropping that asymmetry is real and should be stated plainly: a day
with even one pending PRO job mails everyone the §2.4 cap allows, where recent
digest days ranged from 4 to 2,703 recipients. Under the default `proven` cap
that is **3,487** artists; lift the cap and it is **6,526**. What remains is
§2.1 eligibility — E2 (`jobEmailsEnabled`), the legacy `users.unsubscribe`
flag, and E3 (`email_suppressions`) — plus E6, which stops any artist seeing
the same PRO job twice. Those are the only things between a PRO job and
everyone it is allowed to reach, so none may be weakened without replacing
this gate.

### 3.1 Truth table

| Targeted regular jobs | PRO jobs | Email sent? | Contains |
|---|---|---|---|
| 0 | 0 | **No** | — |
| 0 | 3 | **Yes** (was No) | PRO-only email, 3 PRO |
| 1 | 0 | Yes | 1 job |
| 1 | 3 | Yes | 1 job + 3 PRO |
| 12 | 2 | Yes | 10 jobs + "see all 12" + 2 PRO |

### 3.2 Every PRO job shown is logged

Every artist who *sees* a PRO job gets an `email_send_log` row for it, exactly
as for a regular job. Without this it would reappear in every digest forever.
E6 then excludes it from all future sends.

The row is written for what was **rendered**, not what matched: anything shown
but unlogged comes back tomorrow, and anything logged but not shown is lost to
that artist for good.

---

## 4. Worked examples

**A — Brooklyn dance teacher, services: Substitute Teacher, Weekly Teacher**
Two subbing jobs in Manhattan today, plus one unmapped PRO job ("Major Gift
Officer", Boston). → **Email sent**: 2 job cards + the PRO job listed.
The PRO job is not why she got the email, but she sees it.

**B — Same artist, quiet day.** No regular matches. Three PRO jobs posted.
→ **PRO-only email** with all three. Before 2026-11-30 this was *no email*.

**C — Photographer in Tucson.** A "Competition Photography" job posts in
Phoenix, 100 miles away. → **No match** (distance). If the same job is remote or
`workFromAnywhere`, it **does** match.

**D — Artist with no service types set** (2,040 of them). → Still nothing, and
this is worth understanding properly. In principle a PRO job now reaches her
without needing a service type. In practice the §2.4 warm-list cap excludes
her, because "warm" means *previously emailed* and she has never been emailed —
because she has no service types. **0 of those 2,040 artists are in the warm
cohort**, so the cap and the gap cancel each other out exactly.

The consequence: this change benefits artists who were **already** receiving
job emails (they now get PRO jobs on quiet days, and mapped PRO jobs stop being
narrowed). It does nothing at all for the silent cohort. Reaching them needs a
separate warm-up or validation pass — see §7.

---

## 5. Caps and ordering

| Rule | Value | Status |
|---|---|---|
| Regular job cards per digest | max **10**, then "See all N jobs" | LOCKED |
| Ordering when over the cap | soonest start date, then highest rate | LOCKED |
| PRO items per digest | max **5**, or **10** in a PRO-only email | LOCKED |
| PRO items count toward the 10 | **No** | LOCKED |
| Last-minute emails per artist | max **3** per rolling 24h | LOCKED |
| Digest send time | 1:00 PM ET, daily, content-gated | LOCKED |

### 5.1 What each membership tier sees

Unchanged from the original spec, and it applies to targeted and ride-along PRO
jobs identically — tier controls *what is shown*, never *who it reaches*.

- **PRO members** — full PRO job cards.
- **Free / Basic** — job **title only**, no client, location, rate or details,
  plus the upgrade CTA.

### 5.2 Last-minute path

Regular jobs only. **PRO jobs can never be last-minute** — `premium_jobs` has no
start date column, so the "starts within 48 hours" test cannot be evaluated for
them. This is a structural fact, not a policy choice.

Last-minute requires a targeted match *and* `lastMinuteEnabled`. There is no
broad-reach equivalent: these are immediate, one-per-email sends, and
broadcasting them is exactly the spam risk the system exists to avoid.

---

## 6. What is deliberately NOT filtered

Recorded so nobody "fixes" these later by accident.

1. **PRO jobs are not service-type filtered at all, mapped or not.** PRO volume
   is ~3.5 jobs/week against ~14/week for regular jobs. Precision filtering
   exists to stop the 14, not the 3.5. Filtering PRO strictly would have
   blocked 29 of the 48 then-active PRO jobs — real institutional roles (Major
   Gift Officer, Head of Wardrobe, School Accompanist) with no home in a
   56-type dance-gig taxonomy. **PRO jobs are also not distance filtered**,
   so a Boston role reaches an artist in Tucson; these are relocatable
   institutional posts, not local gigs.
2. **No relevance ranking on PRO jobs yet.** Newest first. Ranking by
   application history is a later refinement (§7).
3. **No frequency cap on the digest** beyond it being daily and content-gated.

---

## 7. Known gaps, accepted for now

| Gap | Consequence | Plan |
|---|---|---|
| 2,040 artists have no service types | Silent. 0 of them are warm, so §2.4 excludes them from PRO jobs too | **Still open.** The PRO change does not reach them; needs a validation or re-engagement pass first |
| 887 artists have no location | No regular jobs; PRO jobs only if already warm | Ask them in-app; no script can fix it |
| PRO jobs unmapped | No longer matters — mapped and unmapped reach the same people | Resolved 2026-11-30 |
| An artist who never matches regular jobs stops seeing PRO jobs | — | **Resolved 2026-11-30**: a PRO job now triggers its own email |
| A PRO job mails every eligible artist at once | Deliverability risk on a list where ~2,940 addresses were never validated | **Mitigated 2026-11-30** by the §2.4 warm-list cap, which holds those addresses back. Still no per-artist frequency cap beyond E6 |
| The ~2,940 never-emailed addresses are now permanently excluded, not warmed | They hear nothing, and nothing will ever warm them, because only regular targeted jobs warm an address and they do not match any | **Open.** Options: third-party validation then bulk-suppress the dead, or admit them in small batches and watch bounces. Doing neither means they stay silent indefinitely |

---

## 8. The build plan

### Done and verified

| | What | Evidence |
|---|---|---|
| ✅ | **Artist geocodes** | 5,292 / 5,292 geocodable, 0 permanent failures. Was 0 |
| ✅ | **Regular jobs require a service type** | Required at post, verified saving end to end. AI parse rewired to the real taxonomy |
| ✅ | **PRO jobs require a service type** | Picker on the Enterprise form, resolves and stores |
| ✅ | **Schema (0052)** | 3 tables, 6 columns, 3 indexes, applied, journal recorded |
| ✅ | **Backlog quarantine** | 3,899 jobs + 243 PRO jobs set `suppressed` |
| ✅ | **PRO mapping tables + General Staff (0053)** | 9 mappings seeded, 10 in review queue |

**3,454 artists are now fully matchable** (coordinates + service types + email).
That number was 0 at the start of the day.

### Remaining

| Phase | What | Depends on |
|---|---|---|
| **2 · Matcher** | One `findMatchingArtists(job)` implementing §2–3. Bounding box then haversine, service-type intersection, exclusion set. Unit tested, sends nothing | nothing — ready |
| **3 · Digest worker** | Scheduled endpoint, hourly cron gated on the New York local hour (1pm ET is 17:00 UTC in summer, 18:00 in winter). Assembles payloads, applies §5 caps, batches SendGrid personalizations | 2 |
| **4 · Last-minute** | 48h check on all three job-activation routes plus edit. Rolling-24h cap read from `email_send_log` | 2 |
| **5 · Opt-out** | `/api/webhooks/sendgrid`, nightly Brevo sync, real Job Alerts section in artist Settings — the current one is a placeholder that saves nothing | 0052 ✅ |
| **6 · Templates + proof** | Two dynamic templates, full dry run via `EMAIL_REDIRECT_TO`, then a real send to safe accounts only | 3, 4 |

### Decisions — all resolved

~~1. SendGrid "Job Alerts" unsubscribe group~~ — **done 2026-08-29, id `33079`.**
   Created via the API on Ramita's instruction. Job alert sends stamp this group;
   everything else keeps the shared transactional group (`24547`), so opting out
   of job alerts no longer risks silencing booking confirmations.

~~2. Confirm §3~~ — **confirmed by Ramita 2026-08-29.** The send gate below is
   the agreed behaviour and supersedes "keep the PRO digest disabled until the
   mapping is done".

~~3. Artist tag backfill~~ — **confirmed as a nice-to-have.** It becomes a
   ranking boost, not a gate. No section 6 doc needed to proceed.

Nothing is currently blocked on Ramita. Next up is phase 2, the matcher.

---

## Change log

**2026-11-30 (b)** — **Warm-list cap** (§2.4). `pro_alerts_audience` defaults
to `proven`, so a PRO job reaches only the 3,487 artists already emailed
successfully, not all 6,526. Verified: the reach of PRO job 1920001 fell from
4,866 to 1,827, with 0 of the 3,039 never-emailed artists in the plan. Note the
catch-22 this creates with the no-service-type cohort — see example D.

**2026-11-30 (a)** — **PRO jobs go to everyone who has not opted out, and
trigger their own email.** Two changes on Ramita's instruction: (1) broad reach now
covers every PRO job rather than only unmapped ones, so a mapped PRO job is no
longer narrowed by the very field that was added to describe it; (2) the §3
gate accepts a PRO job as a trigger, so an artist with no regular match still
hears about one. Verified against production: a mapped PRO job went from a
targeted handful to 4,866 artists (lower than the 6,526 eligible only because
E6 excludes everyone already sent that job), with 0 of the 48 opted-out
artists in the plan. Pinned by `server/jobAlerts/proJobReach.test.ts`.

**2026-08-29** — PRO jobs move from strict service-type matching to
broad-reach-with-ride-along (§3). Reason: PRO volume is a fifth of regular
volume and strict matching would have blocked 29 of 48 live PRO jobs while
narrowing reach versus the Bubble-era system, which sent PRO jobs to everyone
subscribed. Adds the "content, never a trigger" rule as the safety property, and
a new max-5 PRO items cap.
