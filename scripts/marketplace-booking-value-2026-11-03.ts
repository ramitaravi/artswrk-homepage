/**
 * READ-ONLY marketplace booking value by period. Writes nothing.
 *
 * Uses shared/bookingRates.ts (bookingMoney) so the numbers match what the app
 * actually charges — never re-multiplies a stored total, never infers hourly.
 *
 * Value is attributed to the date the WORK HAPPENS (periodStart for recurring
 * bookings, startDate otherwise), so forward-booked 2027 work counts in 2027.
 *
 *   npx tsx scripts/marketplace-booking-value-2026-11-03.ts
 */
import mysql from "mysql2/promise";
import dotenv from "dotenv";
import { bookingMoney } from "../shared/bookingRates";
dotenv.config();

const TODAY = new Date();
const WINDOWS: { label: string; from: string; to: string }[] = [
  { label: "Sep 2026 – Dec 2026", from: "2026-09-01", to: "2026-12-31" },
  { label: "Sep 2026 – Dec 2027", from: "2026-09-01", to: "2027-12-31" },
  { label: "2027 full year",      from: "2027-01-01", to: "2027-12-31" },
];

const c = await mysql.createConnection(process.env.DATABASE_URL!);
const q = async (sql: string): Promise<any[]> => (await c.query(sql))[0] as any[];

// Cancelled and soft-deleted bookings are not marketplace value.
const EXCL = `COALESCE(b.deleted,0)=0 AND COALESCE(b.bookingStatus,'') <> 'Cancelled'`;

const bookings = await q(`
  SELECT b.id, b.rateType, b.hourlyRate, b.flatRate, b.hours,
         b.artistRate, b.clientRate, b.startDate, b.bookingStatus,
         b.paymentStatus, b.isRecurring, b.isAdminBooking, b.bubbleId,
         b.grossProfit, b.stripeFee, b.postFeeRevenue
  FROM bookings b WHERE ${EXCL}`);

const periods = await q(`
  SELECT p.id, p.bookingId, p.periodStart, p.actualHours, p.status, p.invoicePaidAt
  FROM booking_periods p JOIN bookings b ON b.id = p.bookingId WHERE ${EXCL}`);

const reimbRows = await q(`
  SELECT r.bookingId, r.bookingPeriodId, SUM(r.value) v
  FROM reimbursements r JOIN bookings b ON b.id = r.bookingId
  WHERE ${EXCL} GROUP BY r.bookingId, r.bookingPeriodId`);

const reimbByPeriod = new Map<number, number>();
const reimbByBooking = new Map<number, number>();
for (const r of reimbRows) {
  if (r.bookingPeriodId) reimbByPeriod.set(r.bookingPeriodId, Number(r.v) || 0);
  else reimbByBooking.set(r.bookingId, Number(r.v) || 0);
}

const byBookingId = new Map<number, any>(bookings.map(b => [b.id, b]));
const periodsByBooking = new Map<number, any[]>();
for (const p of periods) {
  if (!periodsByBooking.has(p.bookingId)) periodsByBooking.set(p.bookingId, []);
  periodsByBooking.get(p.bookingId)!.push(p);
}

/** One dated unit of marketplace value. */
type Unit = {
  date: Date | null; gmv: number; artistPayout: number; take: number;
  reimbursements: number; legacy: boolean; paid: boolean;
};
const units: Unit[] = [];

for (const b of bookings) {
  const legacy = b.rateType == null;
  const ps = periodsByBooking.get(b.id);
  if (ps?.length) {
    // Recurring / admin booking: each period is invoiced separately.
    for (const p of ps) {
      const money = bookingMoney(
        { rateType: b.rateType, hourlyRate: b.hourlyRate, flatRate: b.flatRate,
          hours: b.hours, legacyArtistTotal: b.artistRate, legacyClientTotal: b.clientRate },
        { hoursOverride: p.actualHours, reimbursements: reimbByPeriod.get(p.id) ?? 0 }
      );
      units.push({
        date: p.periodStart ? new Date(p.periodStart) : null,
        gmv: money.clientTotal, artistPayout: money.artistTotal,
        take: money.clientTotal - money.artistTotal,
        reimbursements: money.reimbursements, legacy,
        paid: !!p.invoicePaidAt || p.status === "client_paid",
      });
    }
  } else {
    const money = bookingMoney(
      { rateType: b.rateType, hourlyRate: b.hourlyRate, flatRate: b.flatRate,
        hours: b.hours, legacyArtistTotal: b.artistRate, legacyClientTotal: b.clientRate },
      { reimbursements: reimbByBooking.get(b.id) ?? 0 }
    );
    units.push({
      date: b.startDate ? new Date(b.startDate) : null,
      gmv: money.clientTotal, artistPayout: money.artistTotal,
      take: money.clientTotal - money.artistTotal,
      reimbursements: money.reimbursements, legacy,
      paid: b.paymentStatus === "Paid",
    });
  }
}

/** The three STORED Bubble-era money columns, attributed to the booking's own
 *  startDate (they are per-booking, never per-period — attributing them to
 *  periods as well would double count). */
type Stored = {
  date: Date | null; gross: number; stripeFee: number; postFee: number;
  hasGross: boolean; hasStripeFee: boolean; hasPostFee: boolean; legacy: boolean;
};
const stored: Stored[] = bookings.map(b => ({
  date: b.startDate ? new Date(b.startDate) : null,
  gross: Number(b.grossProfit) || 0,
  stripeFee: Number(b.stripeFee) || 0,
  postFee: Number(b.postFeeRevenue) || 0,
  hasGross: b.grossProfit != null,
  hasStripeFee: b.stripeFee != null,
  hasPostFee: b.postFeeRevenue != null,
  legacy: b.rateType == null,
}));

const usd = (n: number) => "$" + Math.round(n).toLocaleString();
const sum = (a: Unit[], k: keyof Unit) => a.reduce((t, u) => t + (u[k] as number), 0);

function report(label: string, from: string, to: string) {
  const lo = new Date(from + "T00:00:00Z"), hi = new Date(to + "T23:59:59Z");
  const inWin = units.filter(u => u.date && u.date >= lo && u.date <= hi);
  const done = inWin.filter(u => u.date! <= TODAY);
  const fwd  = inWin.filter(u => u.date! >  TODAY);

  console.log(`\n━━━ ${label} ━━━  (${inWin.length} dated booking-units)`);
  console.table([
    { slice: "occurred to date", units: done.length, revenue: usd(sum(done, "gmv")),
      artistPayouts: usd(sum(done, "artistPayout")), postFeeRevenue: usd(sum(done, "take")) },
    { slice: "future (on books)", units: fwd.length, revenue: usd(sum(fwd, "gmv")),
      artistPayouts: usd(sum(fwd, "artistPayout")), postFeeRevenue: usd(sum(fwd, "take")) },
    { slice: "TOTAL", units: inWin.length, revenue: usd(sum(inWin, "gmv")),
      artistPayouts: usd(sum(inWin, "artistPayout")), postFeeRevenue: usd(sum(inWin, "take")) },
  ]);
  const lg = inWin.filter(u => u.legacy), nv = inWin.filter(u => !u.legacy);
  console.log(`  of which legacy Bubble rows: ${lg.length} units, revenue ${usd(sum(lg, "gmv"))}, post-fee ${usd(sum(lg, "take"))}`);
  console.log(`  of which native (rateType):  ${nv.length} units, revenue ${usd(sum(nv, "gmv"))}, post-fee ${usd(sum(nv, "take"))}`);
  console.log(`  reimbursements inside revenue (pass-through to artist): ${usd(sum(inWin, "reimbursements"))}`);
  console.log(`  marked paid: ${inWin.filter(u => u.paid).length} / ${inWin.length} units`);

  // ── Stored columns, with coverage, so gaps show up instead of reading as $0 ──
  const st = stored.filter(s => s.date && s.date >= lo && s.date <= hi);
  const ssum = (k: "gross" | "stripeFee" | "postFee") => st.reduce((t, s) => t + s[k], 0);
  const cov = (k: "hasGross" | "hasStripeFee" | "hasPostFee") => st.filter(s => s[k]).length;
  console.log(`  ── stored columns (${st.length} bookings dated in window) ──`);
  console.table([
    { column: "grossProfit",    sum: usd(ssum("gross")),     populated: `${cov("hasGross")}/${st.length}` },
    { column: "stripeFee",      sum: usd(ssum("stripeFee")), populated: `${cov("hasStripeFee")}/${st.length}` },
    { column: "postFeeRevenue", sum: usd(ssum("postFee")),   populated: `${cov("hasPostFee")}/${st.length}` },
  ]);
}

console.log(`Bookings: ${bookings.length} active | periods: ${periods.length} | dated units: ${units.length}`);
const undated = units.filter(u => !u.date).length;
if (undated) console.log(`⚠ ${undated} units have no date and are excluded from every window.`);
for (const w of WINDOWS) report(w.label, w.from, w.to);

console.log("\nDefinitions:");
console.log("  Revenue        = what the studio pays (rate + reimbursements + 5% fee) = booking value");
console.log("  Artist payouts = artist receives 100% of rate + reimbursements");
console.log("  PostFeeRevenue = Revenue - artist payouts = what Artswrk keeps");
console.log("  Legacy Bubble rows can show a wider spread (old client/artist rate conversion).");
console.log("\nStored-column caveats (verified in server/db.ts):");
console.log("  grossProfit    — Bubble rows: clientRate - artistRate - stripeFee.");
console.log("                   Native rows: the 5% Connect application fee only (db.ts:5198),");
console.log("                   Stripe's own cost NOT deducted. Two definitions in one column.");
console.log("                   NEVER written for recurring admin bookings (db.ts:5190 early return).");
console.log("  stripeFee      — Bubble-only. No live code writes it.");
console.log("  postFeeRevenue — Bubble-only, 'revenue after Stripe fee', BEFORE paying the artist.");
console.log("                   No live code writes it, so it is ~empty for anything post-cutover.");
console.log("  => For Sep 2026 onward, trust the computed columns above, not these.");

await c.end();
