/**
 * End-to-end test of the Artswrk Data connector against a real MySQL-compatible
 * database: OAuth (register, consent, PKCE token), the MCP endpoint, read-only
 * queries, and preview -> apply -> undo writes.
 *
 * Skipped unless CONNECTOR_TEST_DATABASE_URL points at a disposable database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "crypto";
import express from "express";
import type { Server } from "http";
import mysql from "mysql2/promise";

const DB_URL = process.env.CONNECTOR_TEST_DATABASE_URL;
const ADMIN = { id: 1, openId: "owner-1", role: "admin", email: "rami@example.com", deactivatedAt: null };

vi.mock("../_core/sdk", () => ({ sdk: { authenticateRequest: vi.fn(async () => ADMIN) } }));
vi.mock("../stripe-products", () => ({ STRIPE_PRODUCTS: { ARTIST_PRO: { productId: "prod_PRO" }, ARTIST_BASIC: { productId: "prod_BASIC" } } }));
vi.mock("../stripe", () => ({
  getStripe: () => ({
    customers: { list: async ({ email }: { email: string }) => ({ data: email === "payer@example.com" ? [{ id: "cus_payer" }] : [] }) },
    subscriptions: {
      list: async ({ customer }: { customer: string }) => ({
        data: customer === "cus_payer" ? [{ id: "sub_1", status: "active", items: { data: [{ price: { id: "price_1", product: "prod_PRO" } }] } }] : [],
      }),
      // sub_hidden belongs to a Stripe customer under a different email: only the stored ID finds it.
      retrieve: async (id: string) => {
        if (id === "sub_hidden") return { id, status: "active", items: { data: [{ price: { id: "price_2", product: "prod_PRO" } }] } };
        if (id === "sub_1") return { id, status: "active", items: { data: [{ price: { id: "price_1", product: "prod_PRO" } }] } };
        throw Object.assign(new Error("No such subscription"), { code: "resource_missing", statusCode: 404 });
      },
    },
  }),
}));

describe.skipIf(!DB_URL)("Artswrk Data connector (integration)", () => {
  let server: Server;
  let base = "";
  let db: mysql.Connection;
  let access = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = DB_URL;
    process.env.CONNECTOR_ENABLED = "true";
    process.env.CONNECTOR_ALLOWED_EMAILS = "rami@example.com";
    db = await mysql.createConnection({ uri: DB_URL, timezone: "Z" });
    for (const t of ["users", "bookings", "connector_oauth_clients", "connector_oauth_codes", "connector_oauth_tokens", "connector_changes"]) await db.query(`DROP TABLE IF EXISTS ${t}`);
    await db.query(`CREATE TABLE users (id INT PRIMARY KEY, openId VARCHAR(64), role VARCHAR(16), email VARCHAR(320), deactivatedAt DATETIME NULL,
      userRole VARCHAR(16), firstName VARCHAR(64), lastName VARCHAR(64), artswrkPro TINYINT DEFAULT 0, artswrkBasic TINYINT DEFAULT 0,
      planTier VARCHAR(32), stripeCustomerId VARCHAR(64), stripeSubscriptionId VARCHAR(64), artistStripeProductId VARCHAR(64), bio TEXT, passwordHash VARCHAR(255))`);
    await db.query(`INSERT INTO users VALUES
      (1,'owner-1','admin','rami@example.com',NULL,'Client','Rami','R',0,0,'client_on_demand',NULL,NULL,NULL,NULL,'secret-hash'),
      (2,'a2','user','payer@example.com',NULL,'Artist','Pat','P',1,0,'artist_pro','cus_payer','sub_1',NULL,NULL,'h'),
      (3,'a3','user','free@example.com',NULL,'Artist','Fay','F',0,0,'artist_free',NULL,NULL,NULL,'hi','h'),
      (4,'a4','user','other-email@example.com',NULL,'Artist','Hal','H',1,0,'artist_pro',NULL,NULL,'sub_hidden',NULL,'h')`);
    await db.query(`CREATE TABLE bookings (id INT PRIMARY KEY, startDate DATETIME, hourlyRate DECIMAL(10,2), paymentStatus VARCHAR(32), invoicePaymentToken VARCHAR(64))`);
    await db.query(`INSERT INTO bookings VALUES (10,'2026-12-10 15:00:00',50.00,'unpaid','tok'),(11,'2026-12-11 15:00:00',60.00,'unpaid','tok2')`);

    const { registerArtswrkConnector } = await import("./index");
    const app = express();
    registerArtswrkConnector(app);
    await new Promise<void>((r) => { server = app.listen(0, () => r()); });
    const port = (server.address() as any).port;
    base = `http://127.0.0.1:${port}`;
    process.env.CONNECTOR_PUBLIC_URL = base;
  });

  afterAll(async () => {
    server?.close();
    await db?.end();
    const { getPool } = await import("./store");
    await getPool().end().catch(() => {});
  });

  const rpc = async (method: string, params: unknown, token = access) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, body: res.status === 200 ? await res.json() : null, headers: res.headers };
  };
  const call = async (name: string, args: unknown) => {
    const r = await rpc("tools/call", { name, arguments: args });
    const result = r.body.result;
    return { isError: !!result.isError, text: result.content[0].text as string, json: (() => { try { return JSON.parse(result.content[0].text); } catch { return null; } })() };
  };

  /** What the person does: open the approval link and click Apply (or Cancel). */
  const approve = async (url: string, decision = "apply") => {
    const html = await (await fetch(url)).text();
    const field = (n: string) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)?.[1] ?? "";
    const res = await fetch(url, { method: "POST", body: new URLSearchParams({ ts: field("ts"), token: field("token"), decision }) });
    return { status: res.status, html: await res.text(), page: html };
  };

  it("publishes OAuth metadata", async () => {
    const res = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect((await res.json()).token_endpoint).toBe(`${base}/connector/token`);
  });

  it("only registers Claude redirect URLs", async () => {
    const bad = await fetch(`${base}/connector/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    expect(bad.status).toBe(400);
  });

  it("completes the OAuth flow with PKCE", async () => {
    const redirect = "https://claude.ai/api/mcp/auth_callback";
    const reg = await (await fetch(`${base}/connector/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }) })).json();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const qs = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "st" });
    const consent = await fetch(`${base}/connector/authorize?${qs}`);
    const html = await consent.text();
    expect(html).toContain("Connect Claude to Artswrk data?");
    const field = (n: string) => new RegExp(`name="${n}" value="([^"]*)"`).exec(html)![1];
    const form = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, state: "st", ts: field("ts"), token: field("token"), decision: "allow" });
    const allow = await fetch(`${base}/connector/authorize`, { method: "POST", body: form, redirect: "manual" });
    expect(allow.status).toBe(302);
    const loc = new URL(allow.headers.get("location")!);
    expect(loc.origin).toBe("https://claude.ai");
    expect(loc.searchParams.get("state")).toBe("st");
    const code = loc.searchParams.get("code")!;
    const wrong = await fetch(`${base}/connector/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: "wrong".padEnd(43, "x") }) });
    expect(wrong.status).toBe(400);
    const tok = await (await fetch(`${base}/connector/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }) })).json();
    expect(tok.access_token).toBeTruthy();
    access = tok.access_token;
    const reuse = await fetch(`${base}/connector/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }) });
    expect(reuse.status).toBe(400);
    const refreshed = await (await fetch(`${base}/connector/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) })).json();
    expect(refreshed.access_token).toBeTruthy();
    access = refreshed.access_token;
  });

  it("rejects /mcp without a token", async () => {
    const r = await rpc("tools/list", {}, "nope");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("lists tools", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result.serverInfo.name).toBe("artswrk-data");
    const r = await rpc("tools/list", {});
    const names = r.body.result.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["run_query", "preview_plan_change", "preview_update", "undo_change", "get_change", "list_changes", "describe_tables", "lookup_artist_plan"]));
    // Finding 3: Claude has no tool that writes; only the person's Apply click does.
    expect(names).not.toContain("apply_change");
  });

  it("runs read-only queries and hides secrets", async () => {
    const r = await call("run_query", { sql: "SELECT * FROM users ORDER BY id" });
    expect(r.json.rows[0].passwordHash).toBe("[hidden]");
    const renamed = await call("run_query", { sql: "SELECT passwordHash AS x FROM users" });
    expect(renamed.isError).toBe(true);
    const blocked = await call("run_query", { sql: "UPDATE users SET artswrkPro = 0" });
    expect(blocked.isError).toBe(true);
  });

  it("refuses to downgrade a live Stripe subscriber", async () => {
    const r = await call("preview_plan_change", { user: "payer@example.com", plan: "free", reason: "test" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/live Stripe PRO/);
  });

  it("finds a subscription stored on the account even under another email", async () => {
    const r = await call("preview_plan_change", { user: "4", plan: "free", reason: "test" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/live Stripe PRO/);
  });

  it("previews, applies and undoes a comp", async () => {
    const p = await call("preview_plan_change", { user: "3", plan: "pro", reason: "comp for teaching" });
    expect(p.json.warning).toMatch(/manual grant/);
    const [[before]] = await db.query<any[]>("SELECT artswrkPro, planTier FROM users WHERE id = 3");
    expect(before.planTier).toBe("artist_free");
    expect(p.json.approve_url).toBe(`${base}/connector/approve/${p.json.change_id}`);
    const pending = await call("get_change", { change_id: p.json.change_id });
    expect(pending.json.status).toBe("pending");
    const a = await approve(p.json.approve_url);
    expect(a.page).toContain("Apply change");
    expect(a.html).toContain("Done");
    const [[after]] = await db.query<any[]>("SELECT artswrkPro, artswrkBasic, planTier FROM users WHERE id = 3");
    expect(after).toEqual({ artswrkPro: 1, artswrkBasic: 0, planTier: "artist_pro" });
    const again = await approve(p.json.approve_url);
    expect(again.page).toContain("This change is <b>applied</b>");
    const u = await call("undo_change", { change_id: p.json.change_id, reason: "test undo" });
    await approve(u.json.approve_url);
    const [[restored]] = await db.query<any[]>("SELECT artswrkPro, planTier FROM users WHERE id = 3");
    expect(restored).toEqual({ artswrkPro: 0, planTier: "artist_free" });
    const log = await call("list_changes", {});
    expect(log.json.find((c: any) => c.id === p.json.change_id).status).toBe("undone");
  });

  it("cancels, and rejects a forged or missing approval token", async () => {
    const p = await call("preview_update", { table: "bookings", ids: [11], set: { hourlyRate: 99 }, reason: "test" });
    const forged = await fetch(p.json.approve_url, { method: "POST", body: new URLSearchParams({ ts: String(Date.now()), token: "0".repeat(64), decision: "apply" }) });
    expect(forged.status).toBe(400);
    const c = await approve(p.json.approve_url, "cancel");
    expect(c.html).toContain("Cancelled");
    const [[b]] = await db.query<any[]>("SELECT hourlyRate FROM bookings WHERE id = 11");
    expect(Number(b.hourlyRate)).toBe(60);
  });

  it("re-checks Stripe on undo and at Apply", async () => {
    // Comp Fay to PRO, then she starts paying: undoing the comp must be refused.
    const p = await call("preview_plan_change", { user: "3", plan: "pro", reason: "comp" });
    await approve(p.json.approve_url);
    await db.query("UPDATE users SET stripeSubscriptionId = 'sub_hidden' WHERE id = 3");
    const u = await call("undo_change", { change_id: p.json.change_id, reason: "remove comp" });
    expect(u.isError).toBe(true);
    expect(u.text).toMatch(/live Stripe PRO/);
    // A downgrade previewed before payment is still refused at Apply once they pay.
    await db.query("UPDATE users SET stripeSubscriptionId = NULL WHERE id = 3");
    const d = await call("preview_plan_change", { user: "3", plan: "free", reason: "end comp" });
    expect(d.isError).toBe(false);
    await db.query("UPDATE users SET stripeSubscriptionId = 'sub_hidden' WHERE id = 3");
    const late = await approve(d.json.approve_url);
    expect(late.status).toBe(409);
    expect(late.html).toMatch(/live Stripe PRO/);
    const [[f]] = await db.query<any[]>("SELECT planTier FROM users WHERE id = 3");
    expect(f.planTier).toBe("artist_pro");
  });

  it("updates bookings, locks protected columns, and refuses stale previews", async () => {
    const locked = await call("preview_update", { table: "bookings", ids: [10], set: { invoicePaymentToken: "x" }, reason: "test" });
    expect(locked.isError).toBe(true);
    const paid = await call("preview_update", { table: "bookings", ids: [10], set: { paymentStatus: "paid" }, reason: "test" });
    expect(paid.text).toMatch(/payment/);
    const plan = await call("preview_update", { table: "users", ids: [3], set: { planTier: "artist_pro" }, reason: "test" });
    expect(plan.text).toMatch(/preview_plan_change/);
    const p = await call("preview_update", { table: "bookings", ids: [10, 11], set: { startDate: "2026-12-12T16:00:00Z" }, reason: "rescheduled" });
    expect(p.json.rows).toHaveLength(2);
    const a = await approve(p.json.approve_url);
    expect(a.html).toContain("Done");
    const [rows] = await db.query<any[]>("SELECT startDate FROM bookings ORDER BY id");
    expect(rows.map((r: any) => r.startDate.toISOString())).toEqual(["2026-12-12T16:00:00.000Z", "2026-12-12T16:00:00.000Z"]);
    const stale = await call("preview_update", { table: "bookings", ids: [10], set: { hourlyRate: 75 }, reason: "raise" });
    await db.query("UPDATE bookings SET hourlyRate = 55 WHERE id = 10");
    const s = await approve(stale.json.approve_url);
    expect(s.status).toBe(409);
    expect(s.html).toMatch(/changed since the preview/);
    const [[b]] = await db.query<any[]>("SELECT hourlyRate FROM bookings WHERE id = 10");
    expect(Number(b.hourlyRate)).toBe(55);
  });
});
