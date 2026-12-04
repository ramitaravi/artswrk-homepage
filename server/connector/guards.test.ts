import { describe, expect, it } from "vitest";
import { checkPlanChange, checkReadOnlySql, columnLockReason, maskRow, sameValues, withRowLimit } from "./guards";

describe("checkReadOnlySql", () => {
  it.each([
    "SELECT id, email FROM users WHERE planTier = 'artist_pro'",
    "select count(*) from users;",
    "WITH p AS (SELECT * FROM users) SELECT COUNT(*) FROM p",
    "SHOW TABLES",
    "DESCRIBE bookings",
    "EXPLAIN SELECT * FROM jobs",
    "SELECT updatedAt, deleted FROM bookings",
    "SELECT * FROM users WHERE bio = 'I update; delete; drop table'",
    "SELECT passwordIsTemporary FROM users",
    "SELECT * FROM users WHERE bio = 'passwordHash'",
  ])("allows %s", (sql) => {
    expect(checkReadOnlySql(sql).ok).toBe(true);
  });

  it.each([
    "UPDATE users SET artswrkPro = 0",
    "DELETE FROM users",
    "SELECT 1; DROP TABLE users",
    "WITH x AS (SELECT 1) UPDATE users SET planTier = 'artist_free'",
    "SELECT * FROM users FOR UPDATE",
    "SELECT * INTO OUTFILE '/tmp/x' FROM users",
    "SELECT SLEEP(100)",
    "SET @a = 1",
    "CREATE TABLE x (id int)",
    "select 1 /* hi */ ; update users set role='admin'",
    "",
    // Finding 1: renaming a credential column must not get past masking.
    "SELECT passwordHash AS x FROM users",
    "SELECT `passwordHash` x FROM users",
    "SELECT CONCAT(email, magicLinkToken) FROM users",
    "SELECT invoicePaymentToken FROM bookings",
    "SELECT * FROM connector_oauth_tokens",
  ])("blocks %s", (sql) => {
    expect(checkReadOnlySql(sql).ok).toBe(false);
  });
});

describe("withRowLimit", () => {
  it("adds a limit when missing", () => expect(withRowLimit("SELECT * FROM users", 100)).toMatch(/LIMIT 101$/));
  it("keeps an existing limit", () => expect(withRowLimit("SELECT * FROM users LIMIT 5", 100)).toBe("SELECT * FROM users LIMIT 5"));
  it("leaves SHOW alone", () => expect(withRowLimit("SHOW TABLES", 100)).toBe("SHOW TABLES"));
});

describe("maskRow", () => {
  it("hides secrets", () => {
    expect(maskRow({ email: "a@b.c", passwordHash: "x", invoicePaymentToken: "t", artistStripeReturnCode: "r" }))
      .toEqual({ email: "a@b.c", passwordHash: "[hidden]", invoicePaymentToken: "[hidden]", artistStripeReturnCode: "[hidden]" });
  });
});

describe("columnLockReason", () => {
  it("locks plan columns on users", () => {
    expect(columnLockReason("users", "planTier")).toMatch(/preview_plan_change/);
    expect(columnLockReason("users", "artswrkBasic")).toMatch(/preview_plan_change/);
    expect(columnLockReason("users", "role")).toMatch(/identity/);
    expect(columnLockReason("users", "email")).toMatch(/identity/);
  });
  it("locks ids and secrets everywhere", () => {
    expect(columnLockReason("bookings", "id")).not.toBeNull();
    expect(columnLockReason("bookings", "invoicePaymentToken")).not.toBeNull();
    expect(columnLockReason("jobs", "bubbleId")).not.toBeNull();
  });
  it("locks payment and paid-feature state outside users", () => {
    for (const [t, c] of [["bookings", "paymentStatus"], ["bookings", "invoicePaidAt"], ["bookings", "directPayConfirmedAt"], ["jobs", "unlocked"], ["jobs", "isBoosted"], ["jobs", "boostEndDate"], ["bookings", "stripeFee"]]) {
      expect(columnLockReason(t, c)).not.toBeNull();
    }
  });
  it("allows ordinary fields", () => {
    expect(columnLockReason("bookings", "startDate")).toBeNull();
    expect(columnLockReason("users", "bio")).toBeNull();
  });
});

describe("checkPlanChange", () => {
  it("blocks downgrading a live subscriber", () => {
    expect(checkPlanChange("basic", "pro", true).ok).toBe(false);
    expect(checkPlanChange("free", "basic", true).ok).toBe(false);
  });
  it("allows matching Stripe", () => expect(checkPlanChange("pro", "pro", true)).toEqual({ ok: true }));
  it("allows a comp with a warning", () => {
    const r = checkPlanChange("pro", null, true);
    expect(r.ok && r.warning).toMatch(/manual grant/);
  });
  it("allows removing an unpaid plan", () => expect(checkPlanChange("free", null, true).ok).toBe(true));
  it("fails closed on downgrade when Stripe is unreachable", () => expect(checkPlanChange("free", null, false).ok).toBe(false));
});

describe("sameValues", () => {
  it("compares across types", () => {
    expect(sameValues({ a: 1, b: new Date("2026-01-01T00:00:00Z") }, { a: "1", b: "2026-01-01T00:00:00.000Z" })).toBe(true);
    expect(sameValues({ a: 1 }, { a: 2 })).toBe(false);
  });
});
