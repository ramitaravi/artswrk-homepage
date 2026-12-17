-- Certified teacher directory.
--
-- Teachers certified through Acrobatic Arts, Aerial Arts and Tap Roots, as
-- exported from their backoffice. These are NOT Artswrk users: most of them
-- have never signed up, so they must never be added to `users` (that would put
-- them on email lists, job alerts and artist counts). A teacher is linked to an
-- Artswrk account through userId, set when someone joins with the same email.
--
-- Loaded and refreshed by scripts/import-certified-teachers.mjs.
-- Apply with: node scripts/apply-migration-0059.mjs drizzle/0061_certified_teachers.sql --write

CREATE TABLE certified_teachers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(320) NOT NULL,
  firstName VARCHAR(128) NULL,
  lastName VARCHAR(128) NULL,
  city VARCHAR(128) NULL,
  state VARCHAR(128) NULL,
  country VARCHAR(128) NULL,
  division VARCHAR(128) NULL,
  programs VARCHAR(255) NULL,
  currentPrograms VARCHAR(255) NULL,
  isCurrent BOOLEAN NOT NULL DEFAULT FALSE,
  statusRank INT NOT NULL DEFAULT 99,
  userId INT NULL,
  claimedAt TIMESTAMP NULL,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  hiddenReason VARCHAR(256) NULL,
  sourceSyncedAt TIMESTAMP NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY certified_teachers_email_uniq (email),
  KEY certified_teachers_user (userId),
  KEY certified_teachers_place (country, state),
  KEY certified_teachers_sort (hidden, isCurrent, statusRank)
);

CREATE TABLE certified_licenses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  teacherId INT NOT NULL,
  sourceKey VARCHAR(64) NOT NULL,
  program VARCHAR(64) NOT NULL,
  licenseType VARCHAR(128) NULL,
  course VARCHAR(256) NULL,
  event VARCHAR(256) NULL,
  status VARCHAR(64) NULL,
  startDate DATE NULL,
  endDate DATE NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY certified_licenses_source_uniq (sourceKey),
  KEY certified_licenses_teacher (teacherId)
);

CREATE TABLE certified_courses (
  id INT AUTO_INCREMENT PRIMARY KEY,
  teacherId INT NOT NULL,
  sourceKey VARCHAR(64) NOT NULL,
  program VARCHAR(64) NOT NULL,
  course VARCHAR(256) NULL,
  startDate DATE NULL,
  endDate DATE NULL,
  venue VARCHAR(256) NULL,
  result VARCHAR(64) NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY certified_courses_source_uniq (sourceKey),
  KEY certified_courses_teacher (teacherId)
);
