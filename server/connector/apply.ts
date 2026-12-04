/**
 * Applying a prepared change. Only the approval page (approve.ts) calls this,
 * after the signed-in person clicks Apply. Claude has no tool that applies.
 */
import type mysql from "mysql2/promise";
import { getChange, getPool, type ChangeRecord } from "./store";
import { checkPlanChange, sameValues, type ArtistPlan } from "./guards";
import { stripeArtistPlan } from "./stripeCheck";

const dec = (v: any) => (v && typeof v === "object" && "$date" in v ? new Date(v.$date) : v);
export const decRow = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, dec(v)]));

/** The artist plan a set of users-row values represents, if it touches plan columns. */
export function planFromValues(v: Record<string, unknown>): ArtistPlan | null {
  if (!("planTier" in v || "artswrkPro" in v || "artswrkBasic" in v)) return null;
  if (Number(v.artswrkPro) === 1 || v.planTier === "artist_pro") return "pro";
  if (Number(v.artswrkBasic) === 1 || v.planTier === "artist_basic") return "basic";
  return "free";
}

/** Re-check Stripe for every plan-affecting row, right before writing. */
async function checkPlansNow(c: ChangeRecord): Promise<string | null> {
  if (c.table_name !== "users") return null;
  for (const r of c.rows) {
    const target = planFromValues(r.after);
    if (!target) continue;
    const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
      `SELECT email, stripeCustomerId, stripeSubscriptionId, artistStripeProductId FROM users WHERE id = ?`, [r.id],
    );
    if (!rows[0]) return `User ${r.id} no longer exists.`;
    const s = await stripeArtistPlan(rows[0] as any);
    const rule = checkPlanChange(target, s.plan, s.checked);
    if (!rule.ok) return `User ${r.id}: ${rule.reason}`;
  }
  return null;
}

export type ApplyResult = { ok: true; summary: string } | { ok: false; reason: string };

export async function applyChange(changeId: string, userId: number): Promise<ApplyResult> {
  const c = await getChange(changeId);
  if (!c) return { ok: false, reason: "No change with that ID." };
  if (c.status !== "pending") return { ok: false, reason: `This change is already ${c.status}.` };
  if (c.user_id !== userId) return { ok: false, reason: "This change was prepared by a different account." };
  if (new Date(c.expires_at).getTime() < Date.now()) return { ok: false, reason: "This preview expired. Ask Claude to prepare it again." };

  const planProblem = await checkPlansNow(c);
  if (planProblem) return { ok: false, reason: `Nothing was applied. ${planProblem}` };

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
        return { ok: false, reason: `Row ${r.id} changed since the preview, so nothing was applied. Ask Claude to prepare it again.` };
      }
      await conn.query(`UPDATE \`${c.table_name}\` SET ${fields.map((f) => `\`${f}\` = ?`).join(", ")} WHERE id = ?`, [...fields.map((f) => after[f]), r.id]);
    }
    const [upd] = await conn.execute<mysql.ResultSetHeader>(`UPDATE connector_changes SET status = 'applied', applied_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'pending'`, [c.id]);
    if (!upd.affectedRows) { await conn.rollback(); return { ok: false, reason: "This change was already handled." }; }
    if (c.undo_of) await conn.execute(`UPDATE connector_changes SET status = 'undone' WHERE id = ?`, [c.undo_of]);
    await conn.commit();
    console.log(`[Connector] Applied change ${c.id}, approved in browser by user ${userId}: ${c.summary}`);
    return { ok: true, summary: c.summary };
  } catch (e: any) {
    await conn.rollback().catch(() => {});
    return { ok: false, reason: `Nothing was applied: ${e?.message ?? e}` };
  } finally {
    conn.release();
  }
}

export async function cancelChange(changeId: string, userId: number): Promise<void> {
  await getPool().execute(`UPDATE connector_changes SET status = 'expired' WHERE id = ? AND user_id = ? AND status = 'pending'`, [changeId, userId]);
}
