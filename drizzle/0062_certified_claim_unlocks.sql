-- Claim-your-profile, curated faculty profiles, per-artist unlocks and studio
-- outreach to teachers who haven't joined yet. Builds on 0061.
--
-- Apply with: node scripts/apply-migration-0059.mjs drizzle/0062_certified_claim_unlocks.sql --write

ALTER TABLE certified_teachers
  ADD COLUMN claimToken VARCHAR(64) NULL,
  -- Curated profile, filled before the teacher claims it (BDC Faculty pages,
  -- opt-in form). Shown to studios only once approvedAt is set.
  ADD COLUMN bio TEXT NULL,
  ADD COLUMN photoUrl TEXT NULL,
  ADD COLUMN credits TEXT NULL,
  ADD COLUMN styles VARCHAR(512) NULL,
  ADD COLUMN sourceUrl VARCHAR(512) NULL,
  -- Team-only: rate, travel dates, booking preference, form answers. Never
  -- returned to studios or to the teacher's public profile.
  ADD COLUMN privateNotes JSON NULL,
  ADD COLUMN approvedAt TIMESTAMP NULL,
  ADD COLUMN approvedByUserId INT NULL,
  ADD COLUMN invitedAt TIMESTAMP NULL,
  ADD COLUMN inviteCount INT NOT NULL DEFAULT 0,
  ADD COLUMN emailOptOut BOOLEAN NOT NULL DEFAULT FALSE,
  ADD UNIQUE KEY certified_teachers_claim_token_uniq (claimToken);

-- A studio paid to message one artist without subscribing ($40). Either an
-- Artswrk artist (artistUserId) or a certified teacher who may not have joined
-- yet (certifiedTeacherId); a claim carries the unlock over to the account.
CREATE TABLE artist_unlocks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  clientUserId INT NOT NULL,
  artistUserId INT NULL,
  certifiedTeacherId INT NULL,
  stripeSessionId VARCHAR(255) NOT NULL,
  stripePaymentIntentId VARCHAR(255) NULL,
  amountCents INT NOT NULL DEFAULT 4000,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY artist_unlocks_session_uniq (stripeSessionId),
  KEY artist_unlocks_client_artist (clientUserId, artistUserId),
  KEY artist_unlocks_client_teacher (clientUserId, certifiedTeacherId)
);

-- Messages and job invites a studio sent to a certified teacher who hasn't
-- claimed their profile. Delivered into Messages when they claim.
CREATE TABLE studio_outreach (
  id INT AUTO_INCREMENT PRIMARY KEY,
  clientUserId INT NOT NULL,
  certifiedTeacherId INT NULL,
  artistUserId INT NULL,
  kind VARCHAR(16) NOT NULL,           -- 'message' | 'job_invite'
  jobId INT NULL,
  message TEXT NULL,
  emailedAt TIMESTAMP NULL,
  deliveredAt TIMESTAMP NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY studio_outreach_teacher (certifiedTeacherId, deliveredAt),
  KEY studio_outreach_client (clientUserId, createdAt),
  UNIQUE KEY studio_outreach_invite_uniq (clientUserId, certifiedTeacherId, artistUserId, kind, jobId)
);
