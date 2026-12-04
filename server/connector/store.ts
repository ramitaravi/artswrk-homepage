/**
 * Storage for the Artswrk Data connector: its own mysql2 pool, and the four
 * tables it owns (OAuth clients, codes, tokens, and the change log).
 *
 * The tables are created on first use with CREATE TABLE IF NOT EXISTS, so the
 * connector ships without a migration step. They are not in drizzle/schema.ts
 * on purpose: nothing else in the app reads them.
 */
import mysql from "mysql2/promise";
import { createHash, randomBytes } from "crypto";

let pool: mysql.Pool | null = null;
let ready: Promise<void> | null = null;

export function getPool(): mysql.Pool {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  if (!pool) {
    pool = mysql.createPool({ uri: process.env.DATABASE_URL, timezone: "Z", connectionLimit: 5 });
    pool.on("connection", (c) => { c.query("SET time_zone = '+00:00'"); });
  }
  return pool;
}

export async function ensureTables(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      const p = getPool();
      await p.query(`CREATE TABLE IF NOT EXISTS connector_oauth_clients (
        client_id VARCHAR(64) PRIMARY KEY,
        client_name VARCHAR(255),
        redirect_uris TEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await p.query(`CREATE TABLE IF NOT EXISTS connector_oauth_codes (
        code_hash CHAR(64) PRIMARY KEY,
        client_id VARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge VARCHAR(128) NOT NULL,
        expires_at DATETIME NOT NULL,
        used TINYINT NOT NULL DEFAULT 0)`);
      await p.query(`CREATE TABLE IF NOT EXISTS connector_oauth_tokens (
        token_hash CHAR(64) PRIMARY KEY,
        kind VARCHAR(16) NOT NULL,
        client_id VARCHAR(64) NOT NULL,
        user_id INT NOT NULL,
        expires_at DATETIME NOT NULL,
        revoked TINYINT NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await p.query(`CREATE TABLE IF NOT EXISTS connector_changes (
        id VARCHAR(36) PRIMARY KEY,
        status VARCHAR(16) NOT NULL,
        user_id INT NOT NULL,
        kind VARCHAR(32) NOT NULL,
        table_name VARCHAR(64) NOT NULL,
        summary TEXT NOT NULL,
        reason TEXT NOT NULL,
        rows_json LONGTEXT NOT NULL,
        undo_of VARCHAR(36),
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at DATETIME NOT NULL,
        applied_at DATETIME,
        INDEX idx_connector_changes_created (created_at))`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newSecret = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const newId = () => randomBytes(16).toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");

/** One row in a change: its id, values before, and values to write. */
export type ChangeRow = { id: number; before: Record<string, unknown>; after: Record<string, unknown> };
export type ChangeRecord = {
  id: string; status: "pending" | "applied" | "expired" | "undone"; user_id: number; kind: string;
  table_name: string; summary: string; reason: string; rows: ChangeRow[]; undo_of: string | null;
  created_at: Date; expires_at: Date; applied_at: Date | null;
};

export async function saveChange(c: Omit<ChangeRecord, "created_at" | "applied_at" | "status">): Promise<void> {
  await ensureTables();
  await getPool().execute(
    `INSERT INTO connector_changes (id, status, user_id, kind, table_name, summary, reason, rows_json, undo_of, expires_at)
     VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [c.id, c.user_id, c.kind, c.table_name, c.summary, c.reason, JSON.stringify(c.rows), c.undo_of, c.expires_at],
  );
}

export async function getChange(id: string): Promise<ChangeRecord | null> {
  await ensureTables();
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(`SELECT * FROM connector_changes WHERE id = ?`, [id]);
  if (!rows[0]) return null;
  const r = rows[0];
  return { ...(r as any), rows: JSON.parse(r.rows_json) } as ChangeRecord;
}
