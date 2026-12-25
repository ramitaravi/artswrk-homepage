/**
 * Marketing email consent — wording and rules shared by the sign-up page and
 * the server, so what a person reads is exactly what gets stored as proof.
 *
 * Changing CONSENT_TEXT changes what people agree to. Old rows keep the wording
 * they were shown, because the text is copied onto every record.
 */
export const CONSENT_TEXT = "I agree to receive marketing emails from Artswrk.";

export const EMAIL_SIGNUP_PATH = "/email-signup";
export const EMAIL_SIGNUP_CONFIRM_PATH = "/email-signup/confirm";

export const CONSENT_ROLES = ["artist", "studio_or_company"] as const;
export type ConsentRole = (typeof CONSENT_ROLES)[number];

/** How long a confirmation link works for. */
export const CONFIRM_TTL_DAYS = 7;
