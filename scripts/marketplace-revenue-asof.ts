/**
 * Replay the Sep–Dec 2026 marketplace revenue figure as it stood on a given
 * day, so a drop can be attributed to the row that caused it.
 *
 * Reconstruction rules (the only ones the schema supports):
 *   - a booking/period counts only if it was created on or before T
 *   - a booking counts as live at T if cancelledAt is null or later than T
 *   - soft-deleted rows have no deletedAt, so they are excluded throughout
 *   - hours and reimbursements can only be read at today's values
 */
import "dotenv/config";
import { bookingMoney } from "../shared/bookingRates";
import { getDb } from "../server/db";

const f = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const db = (await getDb())!;
const q = async (sql: string): Promise<any[]> => ((await db.execute(sql)) as any)[0] ?? [];

const bookings = await q(`SELECT id, rateType, hourlyRate, flatRate, hours, artistRate, clientRate, startDate,
  bookingStatus, paymentStatus, deleted, cancelledAt, createdAt FROM bookings WHERE COALESCE(deleted,0)=0`);
const periods = await q(`SELECT id, bookingId, periodStart, actualHours, createdAt FROM booking_periods`);
const reimb = await q(`SELECT bookingId, bookingPeriodId, SUM(value) AS total, MIN(createdAt) AS firstAt
  FROM reimbursements GROUP BY bookingId, bookingPeriodId`);

const pByB = new Map<number, any[]>();
for (const p of periods) { const l = pByB.get(p.bookingId); if (l) l.push(p); else pByB.set(p.bookingId, [p]); }
const rates = (b: any) => ({ rateType: b.rateType, hourlyRate: b.hourlyRate, flatRate: b.flatRate, hours: b.hours, legacyArtistTotal: b.artistRate, legacyClientTotal: b.clientRate });
const LO = new Date("2026-09-01T00:00:00Z"), HI = new Date("2026-12-31T23:59:59.999Z");
const inWin = (d: any) => { if (!d) return false; const x = new Date(d); return x >= LO && x <= HI; };

function asOf(T: Date) {
  const rByP = new Map<number, number>(), rByB = new Map<number, number>();
  for (const r of reimb) {
    if (r.firstAt && new Date(r.firstAt) > T) continue;
    const v = Number(r.total) || 0;
    if (r.bookingPeriodId != null) rByP.set(r.bookingPeriodId, v); else if (r.bookingId != null) rByB.set(r.bookingId, v);
  }
  let rev = 0, pay = 0, n = 0;
  const rows: { label: string; cents: number }[] = [];
  for (const b of bookings) {
    if (b.createdAt && new Date(b.createdAt) > T) continue;
    const cancelled = b.cancelledAt ? new Date(b.cancelledAt) <= T : b.bookingStatus === "Cancelled";
    if (cancelled) continue;
    const ps = (pByB.get(b.id) ?? []).filter(p => !p.createdAt || new Date(p.createdAt) <= T);
    if (ps.length) {
      for (const p of ps) {
        if (!inWin(p.periodStart)) continue;
        const m = bookingMoney(rates(b), { hoursOverride: p.actualHours, reimbursements: rByP.get(p.id) ?? 0 });
        rev += m.clientTotal; pay += m.artistTotal; n++;
        rows.push({ label: `period ${p.id} of bk ${b.id}`, cents: Math.round(m.clientTotal * 100) });
      }
    } else if (inWin(b.startDate)) {
      const m = bookingMoney(rates(b), { reimbursements: rByB.get(b.id) ?? 0 });
      rev += m.clientTotal; pay += m.artistTotal; n++;
      rows.push({ label: `bk ${b.id} ${String(b.startDate).slice(0, 10)}`, cents: Math.round(m.clientTotal * 100) });
    }
  }
  return { cents: Math.round(rev * 100), gp: Math.round((rev - pay) * 100), n, rows };
}

const DAYS = ["2026-11-01", "2026-11-05", "2026-11-08", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13",
  "2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"];
let prev: ReturnType<typeof asOf> | null = null;
for (const d of DAYS) {
  const r = asOf(new Date(`${d}T23:59:59Z`));
  const delta = prev ? r.cents - prev.cents : 0;
  const hit = r.cents === 3497338 ? "  *** matches your $34,973.38 ***" : "";
  console.log(`${d}  rev ${f(r.cents).padStart(12)}  gp ${f(r.gp).padStart(9)}  units ${String(r.n).padStart(4)}  ${prev ? (delta >= 0 ? "+" : "") + f(delta) : ""}${hit}`);
  if (prev) {
    const before = new Map(prev.rows.map(r2 => [r2.label, r2.cents]));
    const after = new Map(r.rows.map(r2 => [r2.label, r2.cents]));
    for (const [k, v] of before) if (!after.has(k)) console.log(`      GONE  ${f(v).padStart(10)}  ${k}`);
    for (const [k, v] of after) if (!before.has(k)) console.log(`      NEW   ${f(v).padStart(10)}  ${k}`);
  }
  prev = r;
}
process.exit(0);
