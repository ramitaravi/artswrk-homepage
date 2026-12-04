/**
 * Tools the Artswrk Data connector gives Claude.
 *
 * Reads run freely. Every write is two steps: a preview_* tool records exactly
 * which rows change (before and after) and returns a change ID; nothing is
 * written until apply_change is called with that ID. Each applied change keeps
 * its before-values, so undo_change can reverse it.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type mysql from "mysql2/promise";
import { getPool, getChange, newId, saveChange, ensureTables, type ChangeRow } from "./store";
import {
  WRITABLE_TABLES, checkPlanChange, checkReadOnlySql, columnLockReason, maskRow, planFlags, sameValues, withRowLimit,
  type ArtistPlan,
} from "./guards";

const MAX_ROWS = Number(process.env.CONNECTOR_MAX_ROWS || 50);
const QUERY_MAX = 500;
const PENDING_TTL_MS = 30 * 60 * 1000;

type Ctx = { userId: number; email: string };
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const fail = (msg: string) => ({ ...text(msg), isError: true });

// Dates survive the JSON round trip in the change log as {"$date": iso}.
const enc = (v: unknown) => (v instanceof Date ? { $date: v.toISOString() } : v);
const dec = (v: any) => (v && typeof v === "object" && "$date" in v ? new Date(v.$date) : v);
const encRow = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, enc(v)]));
const decRow = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, dec(v)]));
const show = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]: [string, any]) => [k, v && typeof v === "object" && "$date" in v ? v.$date : v]));

async function columnsOf(table: string): Promise<Map<string, { type: string; nullable: boolean }>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT COLUMN_NAME c, DATA_TYPE t, IS_NULLABLE n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table],
  );
  return new Map(rows.map((r) => [r.c as string, { type: String(r.t).toLowerCase(), nullable: r.n === "YES" }]));
}

function coerce(value: unknown, col: { type: string; nullable: boolean }, name: string): unknown {
  if (value === null) {
    if (!col.nullable) throw new Error(`${name} can't be empty.`);
    return null;
  }
  if (["datetime", "timestamp", "date"].includes(col.type)) {
    const d = new Date(String(value));
    if (Number.isNaN(d.getTime())) throw new Error(`${name} needs a date, e.g. 2026-12-04T15:00:00Z.`);
    return d;
  }
  if (col.type === "tinyint") return value === true || value === "true" || value === 1 || value === "1" ? 1 : 0;
  if (["int", "bigint", "smallint", "mediumint", "decimal", "float", "double"].includes(col.type)) {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`${name} needs a number.`);
    return n;
  }
  return String(value);
}

async function findUser(ref: string) {
  const isId = /^\d+$/.test(ref.trim());
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT id, email, firstName, lastName, userRole, artswrkPro, artswrkBasic, planTier, stripeCustomerId, stripeSubscriptionId, deactivatedAt
       FROM users WHERE ${isId ? "id = ?" : "LOWER(email) = LOWER(?)"}`, [ref.trim()],
  );
  return rows as any[];
}

/** What Stripe says this person pays for (Artist PRO/Basic), by email and customer ID. */
async function stripeArtistPlan(email: string | null, customerId: string | null): Promise<{ checked: boolean; plan: ArtistPlan | null; subs: string[] }> {
  try {
    const { getStripe } = await import("../stripe");
    const { STRIPE_PRODUCTS } = await import("../stripe-products");
    const stripe = getStripe();
    const customers = new Set<string>();
    if (customerId) customers.add(customerId);
    if (email) for (const c of (await stripe.customers.list({ email, limit: 10 })).data) customers.add(c.id);
    let plan: ArtistPlan | null = null;
    const subs: string[] = [];
    for (const id of customers) {
      for (const s of (await stripe.subscriptions.list({ customer: id, status: "all", limit: 20 })).data) {
        if (!["active", "trialing", "past_due"].includes(s.status)) continue;
        for (const item of s.items.data) {
          const product = typeof item.price.product === "string" ? item.price.product : item.price.product?.id;
          const p: ArtistPlan | null = product === STRIPE_PRODUCTS.ARTIST_PRO.productId ? "pro" : product === STRIPE_PRODUCTS.ARTIST_BASIC.productId ? "basic" : null;
          if (!p) continue;
          subs.push(`${s.id} (${p}, ${s.status})`);
          if (plan !== "pro") plan = p;
        }
      }
    }
    return { checked: true, plan, subs };
  } catch (e: any) {
    console.error("[Connector] Stripe check failed:", e?.message);
    return { checked: false, plan: null, subs: [] };
  }
}

export function buildConnectorServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "artswrk-data", version: "1.0.0" });

  server.registerTool("describe_tables", {
    title: "Describe tables",
    description: "List the Artswrk database tables, or the columns of one table. Start here to learn the schema before querying.",
    inputSchema: { table: z.string().optional().describe("A table name, e.g. users, jobs, bookings. Omit to list all tables.") },
    annotations: { readOnlyHint: true },
  }, async ({ table }) => {
    if (!table) {
      const [rows] = await getPool().query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME name, TABLE_ROWS approx_rows FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
      );
      return text({ tables: rows, writable_tables: WRITABLE_TABLES });
    }
    const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
      `SELECT COLUMN_NAME name, COLUMN_TYPE type, IS_NULLABLE nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table],
    );
    if (!rows.length) return fail(`No table named ${table}.`);
    return text({ table, columns: rows.map((r) => ({ ...r, locked: (WRITABLE_TABLES as readonly string[]).includes(table) ? columnLockReason(table, r.name) : "table is read-only" })) });
  });

  server.registerTool("run_query", {
    title: "Run a read-only query",
    description: "Run one read-only SQL query (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN) on the Artswrk production database (MySQL/TiDB). Results are capped; credential columns are hidden. To change data, use preview_plan_change or preview_update.",
    inputSchema: {
      sql: z.string().describe("One read-only SQL statement."),
      limit: z.number().int().min(1).max(QUERY_MAX).optional().describe(`Max rows to return (default 200, max ${QUERY_MAX}).`),
    },
    annotations: { readOnlyHint: true },
  }, async ({ sql, limit }) => {
    const check = checkReadOnlySql(sql);
    if (!check.ok) return fail(check.reason);
    const max = limit ?? 200;
    const conn = await getPool().getConnection();
    try {
      // Defense in depth: run inside a transaction that is always rolled back.
      await conn.query("BEGIN");
      const [rows] = await conn.query({ sql: withRowLimit(check.sql, max), timeout: 20_000 });
      const list = Array.isArray(rows) ? (rows as any[]) : [];
      console.log(`[Connector] query by user ${ctx.userId}: ${check.sql.slice(0, 200).replace(/\s+/g, " ")}`);
      return text({ row_count: Math.min(list.length, max), truncated: list.length > max, rows: list.slice(0, max).map(maskRow) });
    } catch (e: any) {
      return fail(`Query failed: ${e?.message ?? e}`);
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  });

  server.registerTool("lookup_artist_plan", {
    title: "Look up an artist's plan",
    description: "Show an artist's plan in Artswrk next to what they actually pay for in Stripe.",
    inputSchema: { user: z.string().describe("Email address or user ID.") },
    annotations: { readOnlyHint: true },
  }, async ({ user }) => {
    const rows = await findUser(user);
    if (!rows.length) return fail(`No user found for ${user}.`);
    if (rows.length > 1) return fail(`${rows.length} accounts share that email; use a user ID: ${rows.map((r) => r.id).join(", ")}.`);
    const u = rows[0];
    const s = await stripeArtistPlan(u.email, u.stripeCustomerId);
    return text({ user: { id: u.id, email: u.email, name: `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim(), role: u.userRole, artswrkPro: u.artswrkPro, artswrkBasic: u.artswrkBasic, planTier: u.planTier, deactivated: !!u.deactivatedAt },
      stripe: s.checked ? { paying_for: s.plan ?? "nothing (no live Artist PRO/Basic subscription)", subscriptions: s.subs } : "Stripe couldn't be checked right now" });
  });

  server.registerTool("preview_plan_change", {
    title: "Preview an artist plan change",
    description: "Prepare a change to one artist's plan (free, basic, pro). Checks Stripe first and refuses to downgrade anyone with a live subscription. Writes nothing: returns a change_id to apply only after the person approves the preview.",
    inputSchema: {
      user: z.string().describe("Email address or user ID."),
      plan: z.enum(["free", "basic", "pro"]),
      reason: z.string().min(3).describe("Why, in the person's words (e.g. 'paid by check for 2027')."),
    },
  }, async ({ user, plan, reason }) => {
    await ensureTables();
    const rows = await findUser(user);
    if (!rows.length) return fail(`No user found for ${user}.`);
    if (rows.length > 1) return fail(`${rows.length} accounts share that email; use a user ID: ${rows.map((r) => r.id).join(", ")}.`);
    const u = rows[0];
    if (u.userRole !== "Artist") return fail(`User ${u.id} is a ${u.userRole ?? "non-artist"} account; this tool changes artist plans only.`);
    const after = planFlags(plan);
    const before = { artswrkPro: u.artswrkPro, artswrkBasic: u.artswrkBasic, planTier: u.planTier };
    if (sameValues(before, after)) return text(`User ${u.id} (${u.email}) is already on ${plan}. Nothing to change.`);
    const s = await stripeArtistPlan(u.email, u.stripeCustomerId);
    const rule = checkPlanChange(plan, s.plan, s.checked);
    if (!rule.ok) return fail(rule.reason);
    const id = newId();
    const summary = `Set ${u.email} (user ${u.id}) to ${plan.toUpperCase()}`;
    await saveChange({ id, user_id: ctx.userId, kind: "plan", table_name: "users", summary, reason, rows: [{ id: u.id, before: encRow(before), after: encRow(after) }], undo_of: null, expires_at: new Date(Date.now() + PENDING_TTL_MS) });
    return text({ change_id: id, summary, before, after, stripe: s.checked ? (s.plan ?? "no live subscription") : "unchecked", warning: rule.warning, next_step: "Show this preview to the person. Call apply_change with this change_id only after they approve. Expires in 30 minutes." });
  });

  server.registerTool("preview_update", {
    title: "Preview a record update",
    description: `Prepare an update to specific rows (by ID) in ${WRITABLE_TABLES.join(", ")}. At most ${MAX_ROWS} rows. Paid-plan, identity, ID and credential columns are locked. Writes nothing: returns a change_id to apply only after the person approves the preview.`,
    inputSchema: {
      table: z.enum(WRITABLE_TABLES),
      ids: z.array(z.number().int().positive()).min(1).max(MAX_ROWS).describe("Row IDs to change."),
      set: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).describe("Columns and their new values. Dates as ISO strings."),
      reason: z.string().min(3).describe("Why, in the person's words."),
    },
  }, async ({ table, ids, set, reason }) => {
    await ensureTables();
    const cols = await columnsOf(table);
    const fields = Object.keys(set);
    if (!fields.length) return fail("Nothing to change.");
    const values: Record<string, unknown> = {};
    for (const f of fields) {
      if (!cols.has(f)) return fail(`${table} has no column ${f}. Use describe_tables.`);
      const lock = columnLockReason(table, f);
      if (lock) return fail(lock);
      try { values[f] = coerce(set[f], cols.get(f)!, f); } catch (e: any) { return fail(e.message); }
    }
    const unique = [...new Set(ids)];
    const [rows] = await getPool().query<mysql.RowDataPacket[]>(
      `SELECT id, ${fields.map((f) => `\`${f}\``).join(", ")} FROM \`${table}\` WHERE id IN (?)`, [unique],
    );
    const missing = unique.filter((i) => !rows.some((r) => r.id === i));
    if (missing.length) return fail(`No ${table} rows with ID ${missing.join(", ")}.`);
    const changeRows: ChangeRow[] = rows
      .map((r) => { const { id, ...before } = r as any; return { id, before: encRow(before), after: encRow(values) }; })
      .filter((r) => !sameValues(decRow(r.before), values));
    if (!changeRows.length) return text("Those rows already have these values. Nothing to change.");
    const id = newId();
    const summary = `Update ${changeRows.length} ${table} row(s): ${fields.join(", ")}`;
    await saveChange({ id, user_id: ctx.userId, kind: "update", table_name: table, summary, reason, rows: changeRows, undo_of: null, expires_at: new Date(Date.now() + PENDING_TTL_MS) });
    return text({ change_id: id, summary, rows: changeRows.map((r) => ({ id: r.id, before: show(r.before), after: show(r.after) })), next_step: "Show this preview to the person. Call apply_change with this change_id only after they approve. Expires in 30 minutes." });
  });

  server.registerTool("apply_change", {
    title: "Apply an approved change",
    description: "Apply a change prepared by a preview tool. Only call this after the person has seen the preview and approved it. Fails safely if the rows changed since the preview.",
    inputSchema: { change_id: z.string(), approved_by_person: z.literal(true).describe("Set true only when the person explicitly approved this preview.") },
    annotations: { destructiveHint: true },
  }, async ({ change_id }) => {
    const c = await getChange(change_id);
    if (!c) return fail("No change with that ID.");
    if (c.status !== "pending") return fail(`That change is already ${c.status}.`);
    if (c.user_id !== ctx.userId) return fail("That change was prepared by a different account.");
    if (new Date(c.expires_at).getTime() < Date.now()) return fail("That preview expired. Prepare it again.");
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      for (const r of c.rows) {
        const before = decRow(r.before);
        const after = decRow(r.after);
        const fields = Object.keys(after);
        const [cur] = await conn.query<mysql.RowDataPacket[]>(`SELECT ${fields.map((f) => `\`${f}\``).join(", ")} FROM \`${c.table_name}\` WHERE id = ? FOR UPDATE`, [r.id]);
        if (!cur[0] || !sameValues(cur[0], before)) {
          await conn.rollback();
          return fail(`Row ${r.id} changed since the preview, so nothing was applied. Prepare the change again.`);
        }
        await conn.query(`UPDATE \`${c.table_name}\` SET ${fields.map((f) => `\`${f}\` = ?`).join(", ")} WHERE id = ?`, [...fields.map((f) => after[f]), r.id]);
      }
      await conn.execute(`UPDATE connector_changes SET status = 'applied', applied_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'pending'`, [c.id]);
      if (c.undo_of) await conn.execute(`UPDATE connector_changes SET status = 'undone' WHERE id = ?`, [c.undo_of]);
      await conn.commit();
      console.log(`[Connector] Applied change ${c.id} by user ${ctx.userId}: ${c.summary}`);
      return text({ applied: true, change_id: c.id, summary: c.summary, rows: c.rows.length, undo: "Use undo_change with this change_id to reverse it." });
    } catch (e: any) {
      await conn.rollback().catch(() => {});
      return fail(`Nothing was applied: ${e?.message ?? e}`);
    } finally {
      conn.release();
    }
  });

  server.registerTool("undo_change", {
    title: "Preview undoing a change",
    description: "Prepare a reversal of an applied change, restoring each row's previous values. Returns a new change_id to apply after the person approves. Refuses if the rows were edited again since.",
    inputSchema: { change_id: z.string(), reason: z.string().min(3) },
  }, async ({ change_id, reason }) => {
    const c = await getChange(change_id);
    if (!c) return fail("No change with that ID.");
    if (c.status !== "applied") return fail(`Only applied changes can be undone; this one is ${c.status}.`);
    const id = newId();
    const rows = c.rows.map((r) => ({ id: r.id, before: r.after, after: r.before }));
    const summary = `Undo: ${c.summary}`;
    await saveChange({ id, user_id: ctx.userId, kind: "undo", table_name: c.table_name, summary, reason, rows, undo_of: c.id, expires_at: new Date(Date.now() + PENDING_TTL_MS) });
    return text({ change_id: id, summary, rows: rows.map((r) => ({ id: r.id, before: show(r.before), after: show(r.after) })), next_step: "Show this preview to the person, then apply_change after they approve." });
  });

  server.registerTool("list_changes", {
    title: "List recent changes",
    description: "The connector's change log: who changed what, when, why, and status.",
    inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true },
  }, async ({ limit }) => {
    await ensureTables();
    const [rows] = await getPool().query<mysql.RowDataPacket[]>(
      `SELECT c.id, c.status, c.kind, c.table_name, c.summary, c.reason, c.created_at, c.applied_at, u.email AS by_email
         FROM connector_changes c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.created_at DESC LIMIT ?`, [limit ?? 20],
    );
    return text(rows);
  });

  return server;
}
