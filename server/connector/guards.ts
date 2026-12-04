/**
 * Pure safety rules for the Artswrk Data connector. No I/O here, so every rule
 * is unit-tested (guards.test.ts).
 */

// ── Read-only SQL ────────────────────────────────────────────────────────────

const READ_START = /^(select|with|show|describe|desc|explain)\b/i;
// Any of these words outside a string literal makes a query not read-only.
// `\b` keeps column names such as `updatedAt` or `deleted` from matching.
const WRITE_WORDS = /\b(insert|update|delete|replace|merge|upsert|alter|drop|create|truncate|rename|grant|revoke|set|call|load|handler|lock|unlock|kill|shutdown|flush|install|uninstall|import|analyze|optimize|repair|prepare|execute|deallocate|savepoint|rollback|commit|begin|start)\b/i;
const FORBIDDEN_PHRASES = /\b(into\s+(outfile|dumpfile|@)|for\s+update|for\s+share|lock\s+in\s+share\s+mode|sleep\s*\(|benchmark\s*\(|get_lock\s*\(|load_file\s*\()/i;

/** Remove string literals, quoted identifiers and comments so keyword checks only see SQL. */
export function stripLiteralsAndComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(--|#)[^\n]*/g, " ")
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""')
    .replace(/`(?:[^`]|``)*`/g, "``");
}

export type ReadCheck = { ok: true; sql: string } | { ok: false; reason: string };

/** Accept exactly one read-only statement; return it without a trailing semicolon. */
export function checkReadOnlySql(input: string): ReadCheck {
  const sql = input.trim().replace(/;\s*$/, "").trim();
  if (!sql) return { ok: false, reason: "Empty query." };
  const bare = stripLiteralsAndComments(sql);
  if (bare.includes(";")) return { ok: false, reason: "Only one statement per query." };
  if (!READ_START.test(bare.trim())) return { ok: false, reason: "Only SELECT, WITH, SHOW, DESCRIBE and EXPLAIN are allowed here. Use the preview tools to change data." };
  if (FORBIDDEN_PHRASES.test(bare)) return { ok: false, reason: "That clause is not allowed in a read-only query." };
  const m = bare.match(WRITE_WORDS);
  if (m) return { ok: false, reason: `"${m[1]}" is not allowed in a read-only query. Use the preview tools to change data.` };
  const secret = secretReference(sql);
  if (secret) return { ok: false, reason: secret };
  return { ok: true, sql };
}

/** Append a LIMIT to SELECT/WITH queries that have none at the end. */
export function withRowLimit(sql: string, limit: number): string {
  const bare = stripLiteralsAndComments(sql).trim();
  if (!/^(select|with)\b/i.test(bare)) return sql;
  if (/\blimit\s+\d+(\s*(,|offset)\s*\d+)?\s*$/i.test(bare)) return sql;
  return `${sql}\nLIMIT ${limit + 1}`;
}

/** Credential-like column names (passwordHash, magicLinkToken, invoicePaymentToken, ...). */
const SECRET_COLUMN = /(password(?!istemporary)|passwd|secret|token|hash|apikey|api_key|returncode|cardid|sessionid|magiclink)/i;
/** Tables that are never readable through the connector. */
const SECRET_TABLE = /^connector_oauth_/i;

/**
 * Refuse queries that mention a credential column or table at all. Masking by
 * result column name alone is not enough: `SELECT passwordHash AS x` renames it.
 * Identifiers are checked with string literals removed but backtick-quoted
 * names kept, so `\`passwordHash\`` is caught too. SELECT * stays allowed:
 * its columns keep their real names and are masked in the results.
 */
export function secretReference(sql: string): string | null {
  const noLiterals = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(--|#)[^\n]*/g, " ")
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.|"")*"/g, '""');
  for (const word of noLiterals.match(/[A-Za-z_][A-Za-z0-9_$]*/g) ?? []) {
    if (SECRET_COLUMN.test(word)) return `${word} is a credential column and can't be queried through the connector.`;
    if (SECRET_TABLE.test(word)) return `${word} can't be queried through the connector.`;
  }
  return null;
}

/** Hide credential-like columns in query results (e.g. from SELECT *). */
export function maskRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = SECRET_COLUMN.test(k) && v != null ? "[hidden]" : v;
  return out;
}

// ── Guarded record updates ───────────────────────────────────────────────────

/** Tables the update tool may change. Everything else is read-only. */
export const WRITABLE_TABLES = ["users", "jobs", "bookings", "premium_jobs", "interested_artists"] as const;
export type WritableTable = (typeof WRITABLE_TABLES)[number];

const ALWAYS_LOCKED = /^(id|createdAt|updatedAt|bubble.*|.*(password|secret|token|hash|sessionid|magiclink|returncode|cardid).*)$/i;
/** Money and paid-feature state on jobs, bookings, etc.: Stripe and checkout own these. */
const PAYMENT_LOCKED = /^(.*stripe.*|payment.*|invoice.*|paid.*|.*PaidAt|directPayConfirmedAt|unlocked|isBoosted|boost.*|isPremium)$/i;
/** Paid-plan and identity columns on users: change plans with preview_plan_change only. */
const USER_LOCKED = /^(openId|role|email|loginMethod|lastSignedIn|deactivatedAt|userRole|artswrkPro|artswrkBasic|planTier|clientPremium|enterprise.*|stripe.*|artistStripe.*|clientStripe.*|clientSubscriptionId)$/;

export function columnLockReason(table: string, column: string): string | null {
  if (ALWAYS_LOCKED.test(column)) return `${column} can't be changed through the connector.`;
  if (table !== "users" && PAYMENT_LOCKED.test(column)) return `${column} is payment or paid-feature state and can't be changed through the connector.`;
  if (table === "users" && USER_LOCKED.test(column)) {
    return /plan|pro|basic|premium|enterprise|stripe|subscription/i.test(column)
      ? `${column} is a paid-plan field: use preview_plan_change, which checks Stripe.`
      : `${column} is an identity or access field and can't be changed through the connector.`;
  }
  return null;
}

// ── Artist plan rules ────────────────────────────────────────────────────────

export type ArtistPlan = "free" | "basic" | "pro";
const RANK: Record<ArtistPlan, number> = { free: 0, basic: 1, pro: 2 };

export function planFlags(plan: ArtistPlan) {
  return plan === "pro"
    ? { artswrkPro: 1, artswrkBasic: 0, planTier: "artist_pro" }
    : plan === "basic"
    ? { artswrkPro: 0, artswrkBasic: 1, planTier: "artist_basic" }
    : { artswrkPro: 0, artswrkBasic: 0, planTier: "artist_free" };
}

/**
 * Whether a plan change is allowed given what Stripe says the artist pays for.
 * `stripePlan` null means Stripe could not be checked: downgrades then fail
 * closed, because a wrong downgrade takes away something a person paid for.
 */
export function checkPlanChange(target: ArtistPlan, stripePlan: ArtistPlan | null, stripeChecked: boolean): { ok: true; warning?: string } | { ok: false; reason: string } {
  if (!stripeChecked) {
    return target === "free"
      ? { ok: false, reason: "Stripe couldn't be checked, so a downgrade is blocked. Try again shortly." }
      : { ok: true, warning: "Stripe couldn't be checked; this is recorded as a manual grant." };
  }
  const paid = stripePlan ?? "free";
  if (RANK[target] < RANK[paid]) {
    return { ok: false, reason: `This artist has a live Stripe ${paid.toUpperCase()} subscription. Cancel or change it in Stripe first; the plan follows Stripe automatically.` };
  }
  if (RANK[target] > RANK[paid]) {
    return { ok: true, warning: `No live Stripe ${target.toUpperCase()} subscription: this is a manual grant (comp), recorded with your reason.` };
  }
  return { ok: true };
}

/** Compare a row's current values with the values captured at preview time. */
export function sameValues(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const norm = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
  return Object.keys(b).every((k) => norm(a[k]) === norm(b[k]));
}
