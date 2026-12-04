/**
 * OAuth 2.1 for the Artswrk Data connector, so Claude can connect from
 * claude.ai Settings > Connectors without anyone pasting a password.
 *
 *   /.well-known/oauth-protected-resource   which server issues tokens
 *   /.well-known/oauth-authorization-server endpoints below
 *   POST /connector/register                dynamic client registration (Claude registers itself)
 *   GET  /connector/authorize               must be signed in to Artswrk as an allowed admin; shows Allow
 *   POST /connector/authorize               Allow pressed: issue a one-time code
 *   POST /connector/token                   code (with PKCE) or refresh token -> access token
 *
 * Who may connect: an Artswrk admin (or the app owner) whose email is listed in
 * CONNECTOR_ALLOWED_EMAILS. Empty list = nobody. Redirects go only to Claude.
 */
import express, { type Express, type Request, type Response } from "express";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import type mysql from "mysql2/promise";
import { sdk } from "../_core/sdk";
import { ENV } from "../_core/env";
import { ensureTables, getPool, newSecret, sha256 } from "./store";

const ACCESS_TTL_S = 60 * 60;            // 1 hour
const REFRESH_TTL_S = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL_S = 5 * 60;

export function baseUrl(req: Request): string {
  if (process.env.CONNECTOR_PUBLIC_URL) return process.env.CONNECTOR_PUBLIC_URL.replace(/\/$/, "");
  const proto = String(req.headers["x-forwarded-proto"] ?? req.protocol).split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host).split(",")[0].trim();
  return `${proto}://${host}`;
}

function allowedEmails(): string[] {
  return (process.env.CONNECTOR_ALLOWED_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** The user may use the connector: admin or owner, listed, not deactivated. */
export function isAllowedUser(user: { openId?: string | null; role?: string | null; email?: string | null; deactivatedAt?: Date | null } | null | undefined): boolean {
  if (!user || user.deactivatedAt) return false;
  const isAdmin = user.role === "admin" || (!!ENV.ownerOpenId && user.openId === ENV.ownerOpenId);
  return isAdmin && !!user.email && allowedEmails().includes(user.email.toLowerCase());
}

function isAllowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    const extra = (process.env.CONNECTOR_EXTRA_REDIRECT_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return (u.protocol === "https:" && ["claude.ai", "claude.com"].includes(u.hostname)) || extra.includes(u.origin);
  } catch { return false; }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function consentToken(parts: string[]): string {
  return createHmac("sha256", ENV.cookieSecret || "connector").update(parts.join("|")).digest("hex");
}

function page(res: Response, status: number, title: string, body: string) {
  res.status(status).type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#fafafa;display:flex;justify-content:center;padding:64px 16px;color:#111}
.card{background:#fff;border:1px solid #eee;border-radius:16px;padding:32px;max-width:440px}h1{font-size:20px;margin:0 0 12px}
p,li{color:#444;line-height:1.5;font-size:15px}button{background:#F25722;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:15px;font-weight:600;cursor:pointer}
.secondary{background:#fff;color:#111;border:1px solid #ddd;margin-left:8px}</style></head><body><div class="card">${body}</div></body></html>`);
}

type AuthorizeParams = { client_id: string; redirect_uri: string; code_challenge: string; state: string };

async function loadClient(clientId: string): Promise<{ redirect_uris: string[]; client_name: string | null } | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(`SELECT * FROM connector_oauth_clients WHERE client_id = ?`, [clientId]);
  return rows[0] ? { redirect_uris: JSON.parse(rows[0].redirect_uris), client_name: rows[0].client_name } : null;
}

async function issueTokens(clientId: string, userId: number) {
  const access = newSecret();
  const refresh = newSecret();
  const now = Date.now();
  await getPool().execute(
    `INSERT INTO connector_oauth_tokens (token_hash, kind, client_id, user_id, expires_at) VALUES (?, 'access', ?, ?, ?), (?, 'refresh', ?, ?, ?)`,
    [sha256(access), clientId, userId, new Date(now + ACCESS_TTL_S * 1000), sha256(refresh), clientId, userId, new Date(now + REFRESH_TTL_S * 1000)],
  );
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "artswrk" };
}

/** Resolve a bearer token to an allowed user, or null. */
export async function userForAccessToken(token: string) {
  await ensureTables();
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT user_id FROM connector_oauth_tokens WHERE token_hash = ? AND kind = 'access' AND revoked = 0 AND expires_at > UTC_TIMESTAMP()`,
    [sha256(token)],
  );
  if (!rows[0]) return null;
  const [users] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT id, openId, role, email, deactivatedAt FROM users WHERE id = ?`, [rows[0].user_id],
  );
  const user = users[0] as any;
  return isAllowedUser(user) ? (user as { id: number; email: string }) : null;
}

export function registerConnectorOAuth(app: Express) {
  const metadata = (req: Request) => {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/connector/authorize`,
      token_endpoint: `${base}/connector/token`,
      registration_endpoint: `${base}/connector/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["artswrk"],
    };
  };
  const resource = (req: Request) => ({ resource: `${baseUrl(req)}/mcp`, authorization_servers: [baseUrl(req)], scopes_supported: ["artswrk"] });

  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (req, res) => res.json(resource(req)));
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"], (req, res) => res.json(metadata(req)));

  app.post("/connector/register", express.json({ limit: "32kb" }), async (req, res) => {
    const uris: unknown = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && isAllowedRedirect(u))) {
      return res.status(400).json({ error: "invalid_redirect_uri", error_description: "Only Claude's callback URLs can register." });
    }
    await ensureTables();
    const clientId = newSecret(18);
    const name = typeof req.body?.client_name === "string" ? req.body.client_name.slice(0, 255) : null;
    await getPool().execute(`INSERT INTO connector_oauth_clients (client_id, client_name, redirect_uris) VALUES (?, ?, ?)`, [clientId, name, JSON.stringify(uris)]);
    res.status(201).json({ client_id: clientId, client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
  });

  /** Validate the authorize request; returns the params or sends an error page. */
  async function checkAuthorize(q: Record<string, any>, res: Response): Promise<AuthorizeParams | null> {
    const p = { client_id: String(q.client_id ?? ""), redirect_uri: String(q.redirect_uri ?? ""), code_challenge: String(q.code_challenge ?? ""), state: String(q.state ?? "") };
    await ensureTables();
    const client = p.client_id ? await loadClient(p.client_id) : null;
    if (!client || !client.redirect_uris.includes(p.redirect_uri) || !isAllowedRedirect(p.redirect_uri)) {
      page(res, 400, "Can't connect", `<h1>Can't connect</h1><p>This connection request isn't valid. Remove the connector in Claude and add it again.</p>`);
      return null;
    }
    if ((q.response_type ?? "code") !== "code" || q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) {
      page(res, 400, "Can't connect", `<h1>Can't connect</h1><p>Unsupported sign-in request.</p>`);
      return null;
    }
    return p;
  }

  app.get("/connector/authorize", async (req, res) => {
    const p = await checkAuthorize(req.query as any, res);
    if (!p) return;
    let user: any = null;
    try { user = await sdk.authenticateRequest(req); } catch { user = null; }
    if (!user) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
    if (!isAllowedUser(user)) {
      return page(res, 403, "Not allowed", `<h1>Not allowed</h1><p>You're signed in as ${esc(user.email ?? "this account")}, which isn't allowed to connect Claude to Artswrk data.</p>`);
    }
    const ts = String(Date.now());
    const token = consentToken([String(user.id), p.client_id, p.redirect_uri, p.code_challenge, ts]);
    const hidden = Object.entries({ ...p, ts, token }).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("");
    page(res, 200, "Connect Claude to Artswrk", `<h1>Connect Claude to Artswrk data?</h1>
<p>Signed in as <b>${esc(user.email)}</b>. Claude will be able to:</p>
<ul><li>Look up data (read-only queries)</li><li>Prepare changes to plans and records, which apply only after you approve each one</li></ul>
<p>Every change is backed up and logged. You can remove access any time in Claude's connector settings.</p>
<form method="post" action="/connector/authorize">${hidden}<button type="submit" name="decision" value="allow">Allow</button><button class="secondary" type="submit" name="decision" value="deny">Cancel</button></form>`);
  });

  app.post("/connector/authorize", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
    const p = await checkAuthorize({ ...req.body, response_type: "code", code_challenge_method: "S256" }, res);
    if (!p) return;
    let user: any = null;
    try { user = await sdk.authenticateRequest(req); } catch { user = null; }
    if (!isAllowedUser(user)) return page(res, 403, "Not allowed", `<h1>Not allowed</h1><p>Sign in to Artswrk as an allowed admin and try again.</p>`);
    const ts = String(req.body.ts ?? "");
    const expected = consentToken([String(user.id), p.client_id, p.redirect_uri, p.code_challenge, ts]);
    const given = String(req.body.token ?? "");
    const fresh = Date.now() - Number(ts) < 10 * 60 * 1000;
    if (!fresh || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      return page(res, 400, "Expired", `<h1>That request expired</h1><p>Go back to Claude and connect again.</p>`);
    }
    const back = new URL(p.redirect_uri);
    if (p.state) back.searchParams.set("state", p.state);
    if (req.body.decision !== "allow") {
      back.searchParams.set("error", "access_denied");
      return res.redirect(302, back.toString());
    }
    const code = newSecret();
    await getPool().execute(
      `INSERT INTO connector_oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [sha256(code), p.client_id, user.id, p.redirect_uri, p.code_challenge, new Date(Date.now() + CODE_TTL_S * 1000)],
    );
    console.log(`[Connector] Authorized client ${p.client_id} for user ${user.id}`);
    back.searchParams.set("code", code);
    res.redirect(302, back.toString());
  });

  app.post("/connector/token", express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" }), async (req, res) => {
    await ensureTables();
    const b = req.body ?? {};
    const fail = (error: string, d?: string) => res.status(400).json({ error, error_description: d });
    res.set("Cache-Control", "no-store");
    if (b.grant_type === "authorization_code") {
      const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
        `SELECT * FROM connector_oauth_codes WHERE code_hash = ? AND used = 0 AND expires_at > UTC_TIMESTAMP()`, [sha256(String(b.code ?? ""))],
      );
      const c = rows[0];
      if (!c || c.client_id !== b.client_id || c.redirect_uri !== b.redirect_uri) return fail("invalid_grant");
      const challenge = createHash("sha256").update(String(b.code_verifier ?? "")).digest("base64url");
      if (challenge !== c.code_challenge) return fail("invalid_grant", "PKCE check failed");
      const [upd] = await getPool().execute<mysql.ResultSetHeader>(`UPDATE connector_oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0`, [c.code_hash]);
      if (!upd.affectedRows) return fail("invalid_grant");
      return res.json(await issueTokens(c.client_id, c.user_id));
    }
    if (b.grant_type === "refresh_token") {
      const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
        `SELECT * FROM connector_oauth_tokens WHERE token_hash = ? AND kind = 'refresh' AND revoked = 0 AND expires_at > UTC_TIMESTAMP()`, [sha256(String(b.refresh_token ?? ""))],
      );
      const t = rows[0];
      if (!t || (b.client_id && t.client_id !== b.client_id)) return fail("invalid_grant");
      const [users] = await getPool().execute<mysql.RowDataPacket[]>(`SELECT id, openId, role, email, deactivatedAt FROM users WHERE id = ?`, [t.user_id]);
      if (!isAllowedUser(users[0] as any)) return fail("invalid_grant", "Access was removed");
      await getPool().execute(`UPDATE connector_oauth_tokens SET revoked = 1 WHERE token_hash = ?`, [t.token_hash]);
      return res.json(await issueTokens(t.client_id, t.user_id));
    }
    return fail("unsupported_grant_type");
  });
}
