# Runbook: Reconcile artist plans after the 3 Dec 2026 incident

**For Claude Code.** Follow these steps in order. Stop and wait for Rami's
approval at every step marked **STOP**. Never run `--apply` without it.

## Cause is not yet confirmed
Manus's investigation (4 Dec) found no evidence that the Bubble sync ran in the
window: `sync_runs` has no runs since 29 Jul, and the 06:00 UTC cron failed.
The exact payload written matches the Admin `bulkSetArtistPlan` override.
The repair does not depend on knowing the cause.

## Background
On 3 Dec 2026, 18:02–18:12 UTC, about 5,005 user rows were bulk-written from
Bubble data. The result was `artswrkPro=0, artswrkBasic=1, planTier='artist_basic'`
for 4,994 artists.

- **PRO problem:** about 133 artists who pay for PRO in Stripe lost PRO.
- **Basic problem:** thousands of artists who never paid now have Basic.

Stripe is the source of truth. PR #63 turns the Bubble sync off and stops
Bubble from ever writing `artswrkPro`/`artswrkBasic` again.

Script: `scripts/restore-paid-plans-from-stripe.mjs`. Read its header first.

## Step 0: Make sure it can't happen again mid-fix
1. Confirm PR #63 (`fix/disable-bubble-sync-protect-pro`) is merged and
   published in Manus, or that the Manus `bubble-sync` cron is paused.
2. Do not run any script in `scripts/` that syncs from Bubble.

## Step 1: Get the code
```
git fetch origin && git checkout main && git pull
# If PR #63 is not merged yet:
git checkout fix/disable-bubble-sync-protect-pro
```
Use the production env (`DATABASE_URL`, `STRIPE_SECRET_KEY` with live keys).

## Step 2: Snapshot (needed for the Basic fix)
Ask Rami whether Manus has a database backup from **before 18:00 UTC on
3 Dec 2026**. If it does, restore it to a **separate** database (never over
production) and set `SNAPSHOT_DATABASE_URL` to it.

## Step 3: PRO fix, dry run
```
node scripts/restore-paid-plans-from-stripe.mjs
```
Report to Rami:
- the Stripe live PRO and Basic counts (PRO should be about 161)
- the `restore_pro` and `restore_basic` counts
- every unmatched Stripe subscription (paying, but no Artist account found)
- every `held` row and its reason (duplicate emails, shared customer IDs,
  conflicting matches). These are never written; Rami decides each one.
- 5 sample rows from the CSV

Sanity check: current PRO count plus `restore_pro` should come out close to
the Stripe PRO count.

**STOP.** Wait for approval.

## Step 4: PRO fix, apply
```
node scripts/restore-paid-plans-from-stripe.mjs --apply
```
Then verify:
```sql
SELECT COUNT(*) FROM users WHERE userRole='Artist' AND artswrkPro=1;
SELECT planTier, COUNT(*) FROM users WHERE userRole='Artist' GROUP BY planTier;
```
Expected: the PRO count is about the Stripe PRO count (about 161). The Admin
page should show the same. Note the backup table name the script prints.

## Step 5: Basic fix, dry run
With a snapshot (preferred):
```
SNAPSHOT_DATABASE_URL=... node scripts/restore-paid-plans-from-stripe.mjs --fix-basic
```
Without a snapshot (only if Rami says so):
```
node scripts/restore-paid-plans-from-stripe.mjs --fix-basic --no-snapshot
```
Report to Rami:
- the `revert_false_basic` count
- the `held` count and its reasons
- the Basic count after the fix, which should equal the live Stripe Basic subs
  plus any comps or legacy accounts the snapshot kept
- 10 sample `revert_false_basic` rows

Without a snapshot, also flag that any Basic comps granted by hand in Admin
(no Stripe subscription) will be reverted. Ask Rami for a list of comps to
exclude.

**STOP.** Wait for approval.

## Step 6: Basic fix, apply
Run the same command as Step 5 with `--apply` added. Verify:
```sql
SELECT COUNT(*) FROM users WHERE userRole='Artist' AND artswrkBasic=1 AND artswrkPro=0;
SELECT planTier, COUNT(*) FROM users WHERE userRole='Artist' GROUP BY planTier;
```

## Step 7: Wrap up
- Send Rami the final counts, both backup table names and the CSV files.
  The CSVs contain emails: keep them out of git (they are gitignored).
- Spot-check 3 restored PRO artists by logging in as them (Admin
  impersonation) and confirming PRO features show.
- **Undo, if needed:** the script prints a one-line `UPDATE ... JOIN backup`
  statement that restores every artist's plan columns from the backup table.
