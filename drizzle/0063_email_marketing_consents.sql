-- Proof of marketing email consent (double opt-in).
--
-- One row per sign-up, never overwritten: a second sign-up from the same
-- address is a second row. Only confirmedAt means "yes" -- a row without it is
-- somebody who filled in the form and never clicked the link.
--
-- New table only. Nothing existing is touched, and no existing user or lead is
-- marked as opted in.
--
-- Numbered 0063 because open branches already use 0061 and 0062.

CREATE TABLE email_marketing_consents (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(320) NOT NULL,
  firstName VARCHAR(100) NOT NULL,
  role ENUM('artist','studio_or_company') NOT NULL,
  consentText VARCHAR(512) NOT NULL,
  sourcePage VARCHAR(255) NOT NULL,
  ipAddress VARCHAR(64) NULL,
  userAgent VARCHAR(512) NULL,
  tokenHash CHAR(64) NOT NULL,
  tokenExpiresAt TIMESTAMP NULL,
  confirmationSentAt TIMESTAMP NULL,
  confirmedAt TIMESTAMP NULL,
  confirmedIpAddress VARCHAR(64) NULL,
  confirmedUserAgent VARCHAR(512) NULL,
  brevoSyncedAt TIMESTAMP NULL,
  brevoUnblockedAt TIMESTAMP NULL,
  brevoLastError VARCHAR(512) NULL,
  unsubscribedAt TIMESTAMP NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE INDEX email_marketing_consents_token (tokenHash),
  INDEX email_marketing_consents_email (email, createdAt),
  INDEX email_marketing_consents_ip (ipAddress, createdAt)
);
