/**
 * The approval page: the only way a connector change gets written.
 *
 * Claude prepares a change and gives the person a link. The person opens it,
 * signed in to Artswrk as an allowed admin, sees every row's before and after,
 * and clicks Apply. Claude can't click it: the page needs the person's own
 * Artswrk session and a per-page token, so "the person approved" is verified
 * by the person, not asserted by the model.
 */
import express, { type Express, type Response } from "express";
import { createHmac, timingSafeEqual } from "crypto";
import { sdk } from "../_core/sdk";
import { ENV } from "../_core/env";
import { isAllowedUser } from "./oauth";
import { getChange } from "./store";
import { applyChange, cancelChange } from "./apply";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const show = (v: any) => (v && typeof v === "object" && "$date" in v ? v.$date : v === null ? "(empty)" : v);
const token = (changeId: string, userId: number, ts: string) =>
  createHmac("sha256", ENV.cookieSecret || "connector").update(`approve|${changeId}|${userId}|${ts}`).digest("hex");

function page(res: Response, status: number, body: string) {
  res.status(status).set("Cache-Control", "no-store").type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Approve change · Artswrk</title>
<style>body{font-family:system-ui,sans-serif;background:#fafafa;padding:48px 16px;color:#111;display:flex;justify-content:center}
.card{background:#fff;border:1px solid #eee;border-radius:16px;padding:28px;max-width:760px;width:100%}h1{font-size:20px;margin:0 0 8px}
p{color:#444;line-height:1.5}table{border-collapse:collapse;width:100%;font-size:14px;margin:16px 0}th,td{text-align:left;padding:8px;border-bottom:1px solid #eee;vertical-align:top}
th{color:#666;font-weight:600}.old{color:#b3261e;text-decoration:line-through}.new{color:#1d7a4c;font-weight:600}
button{background:#F25722;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:15px;font-weight:600;cursor:pointer}
.secondary{background:#fff;color:#111;border:1px solid #ddd;margin-left:8px}.meta{font-size:13px;color:#666}</style></head><body><div class="card">${body}</div></body></html>`);
}

async function signedInAllowed(req: express.Request) {
  let user: any = null;
  try { user = await sdk.authenticateRequest(req); } catch { user = null; }
  return isAllowedUser(user) ? user : null;
}

export function registerApprovalPage(app: Express) {
  app.get("/connector/approve/:id", async (req, res) => {
    const user = await signedInAllowed(req);
    if (!user) return res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
    const c = await getChange(req.params.id);
    if (!c || c.user_id !== user.id) return page(res, 404, `<h1>Change not found</h1><p>This link isn't valid for your account.</p>`);
    const rows = c.rows.map((r) => Object.keys(r.after).map((f) =>
      `<tr><td>${esc(r.id)}</td><td>${esc(f)}</td><td class="old">${esc(show(r.before[f]))}</td><td class="new">${esc(show(r.after[f]))}</td></tr>`).join("")).join("");
    const head = `<h1>${esc(c.summary)}</h1><p class="meta">Table <b>${esc(c.table_name)}</b> · ${c.rows.length} row(s) · prepared by Claude for ${esc(user.email)}</p><p><b>Reason:</b> ${esc(c.reason)}</p>
<table><tr><th>Row</th><th>Field</th><th>Now</th><th>After</th></tr>${rows}</table>`;
    if (c.status !== "pending") return page(res, 200, `${head}<p>This change is <b>${esc(c.status)}</b>.</p>`);
    if (new Date(c.expires_at).getTime() < Date.now()) return page(res, 200, `${head}<p>This preview expired. Ask Claude to prepare it again.</p>`);
    const ts = String(Date.now());
    page(res, 200, `${head}<p>Nothing changes until you click Apply. Stripe is re-checked, and if any row changed since the preview, nothing is written. Every change is logged and can be undone.</p>
<form method="post" action="/connector/approve/${esc(c.id)}"><input type="hidden" name="ts" value="${ts}"><input type="hidden" name="token" value="${token(c.id, user.id, ts)}">
<button type="submit" name="decision" value="apply">Apply change</button><button class="secondary" type="submit" name="decision" value="cancel">Cancel</button></form>`);
  });

  app.post("/connector/approve/:id", express.urlencoded({ extended: false, limit: "8kb" }), async (req, res) => {
    const user = await signedInAllowed(req);
    if (!user) return page(res, 403, `<h1>Not allowed</h1><p>Sign in to Artswrk as an allowed admin and open the link again.</p>`);
    const id = req.params.id;
    const ts = String(req.body?.ts ?? "");
    const expected = token(id, user.id, ts);
    const given = String(req.body?.token ?? "");
    if (Date.now() - Number(ts) > 15 * 60 * 1000 || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      return page(res, 400, `<h1>This page expired</h1><p>Open the link again and click Apply.</p>`);
    }
    if (req.body?.decision !== "apply") {
      await cancelChange(id, user.id);
      return page(res, 200, `<h1>Cancelled</h1><p>Nothing was changed. You can close this tab.</p>`);
    }
    const r = await applyChange(id, user.id);
    if (!r.ok) return page(res, 409, `<h1>Not applied</h1><p>${esc(r.reason)}</p>`);
    page(res, 200, `<h1>Done</h1><p>${esc(r.summary)}</p><p class="meta">Logged as change ${esc(id)}. To reverse it, ask Claude to undo this change.</p>`);
  });
}
