/**
 * Marketplace booking value by period, for the admin dashboard.
 *
 * Why this exists rather than summing a column:
 *
 *  - `bookings.postFeeRevenue` and `bookings.stripeFee` are Bubble-era columns.
 *    Nothing in the live code writes either one, so they are empty for every
 *    booking made since the cutover — summing them for a recent window returns
 *    a number that looks real and is near-zero.
 *  - `bookings.grossProfit` holds two different definitions. On Bubble rows it
 *    is `clientRate - artistRate - stripeFee` (margin net of Stripe). On native
 *    rows `recordBookingPayment` writes the 5% Connect application fee into it
 *    (db.ts), with Stripe's own cost NOT deducted. It is also never written for
 *    recurring admin bookings, which return early there.
 *
 * So the figures below are computed from the rate fields through the one
 * sanctioned helper, `bookingMoney()`, which already knows that a legacy
 * artistRate is a booking TOTAL while a native hourlyRate is per-hour. The
 * stored columns are still reported alongside, with a populated-row count, so
 * their coverage gaps are visible instead of reading as $0.
 *
 * Value is attributed to the date the WORK HAPPENS — `periodStart` for a week
 * of a recurring booking, `startDate` otherwise — so forward-booked work counts
 * in the period it will be delivered, which is the only reading under which a
 * future calendar year is meaningful.
 */
import { bookingMoney } from "../shared/bookingRates";
import { getDb } from "./db";

/** Launch of the native marketplace — the anchor all windows start from. */
export const MARKETPLACE_EPOCH = "2026-09-01";

export interface ValueWindow {
  key: string;
  label: string;
  /** Inclusive ISO date. */
  from: string;
  /** Inclusive ISO date. */
  to: string;
}

/** The three windows, derived from the epoch so the labels can't drift. */
export function defaultWindows(epoch = MARKETPLACE_EPOCH): ValueWindow[] {
  const y0 = Number(epoch.slice(0, 4));
  const y1 = y0 + 1;
  const monthName = new Date(epoch + "T00:00:00Z").toLocaleDateString("en-US", {
    month: "short", timeZone: "UTC",
  });
  return [
    { key: "epochToY0End", label: `${monthName} ${y0} – Dec ${y0}`, from: epoch, to: `${y0}-12-31` },
    { key: "epochToY1End", label: `${monthName} ${y0} – Dec ${y1}`, from: epoch, to: `${y1}-12-31` },
    { key: "y1Full", label: `${y1} full year`, from: `${y1}-01-01`, to: `${y1}-12-31` },
  ];
}

// ─── Input row shapes (only the columns this needs) ─────────────────────────

export interface ValueBookingRow {
  id: number;
  rateType: "hourly" | "flat" | null;
  hourlyRate: number | null;
  flatRate: number | null;
  hours: number | null;
  artistRate: number | null;
  clientRate: number | null;
  startDate: Date | string | null;
  paymentStatus: string | null;
  grossProfit: number | null;
  stripeFee: number | null;
  postFeeRevenue: number | null;
}

export interface ValuePeriodRow {
  id: number;
  bookingId: number;
  periodStart: Date | string | null;
  actualHours: number | null;
  status: string | null;
  invoicePaidAt: Date | string | null;
}

export interface ValueReimbursementRow {
  bookingId: number | null;
  bookingPeriodId: number | null;
  total: number | null;
}

// ─── Output shapes ──────────────────────────────────────────────────────────

/** All amounts in cents, to match the rest of the admin dashboard. */
export interface ValueTotals {
  revenueCents: number;
  artistPayoutCents: number;
  postFeeRevenueCents: number;
  reimbursementCents: number;
  units: number;
}

export interface WindowValue {
  key: string;
  label: string;
  from: string;
  to: string;
  occurred: ValueTotals;
  future: ValueTotals;
  total: ValueTotals;
  /** Legacy Bubble rows vs native rows, on total revenue — the margin models differ. */
  legacyRevenueCents: number;
  nativeRevenueCents: number;
  paidUnits: number;
  /** Stored columns, reported with coverage so gaps don't masquerade as zero. */
  stored: {
    bookingsDated: number;
    grossProfitCents: number;
    grossProfitPopulated: number;
    stripeFeeCents: number;
    stripeFeePopulated: number;
    postFeeRevenueCents: number;
    postFeeRevenuePopulated: number;
  };
}

export interface MarketplaceValueResult {
  windows: WindowValue[];
  /** Units with no work date at all — excluded from every window. */
  undatedUnits: number;
  totalUnits: number;
  generatedAt: string;
}

// ─── Aggregation (pure — no DB, unit tested) ────────────────────────────────

/** One dated slice of marketplace value: a whole booking, or one of its weeks. */
interface Unit {
  date: Date | null;
  revenue: number;
  artistPayout: number;
  reimbursements: number;
  legacy: boolean;
  paid: boolean;
}

const toCents = (dollars: number) => Math.round(dollars * 100);
const asDate = (v: Date | string | null): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

function emptyTotals(): ValueTotals {
  return { revenueCents: 0, artistPayoutCents: 0, postFeeRevenueCents: 0, reimbursementCents: 0, units: 0 };
}

function totalsFor(units: Unit[]): ValueTotals {
  const revenue = units.reduce((t, u) => t + u.revenue, 0);
  const payouts = units.reduce((t, u) => t + u.artistPayout, 0);
  return {
    revenueCents: toCents(revenue),
    artistPayoutCents: toCents(payouts),
    postFeeRevenueCents: toCents(revenue - payouts),
    reimbursementCents: toCents(units.reduce((t, u) => t + u.reimbursements, 0)),
    units: units.length,
  };
}

export function aggregateMarketplaceValue(
  bookingRows: ValueBookingRow[],
  periodRows: ValuePeriodRow[],
  reimbursementRows: ValueReimbursementRow[],
  windows: ValueWindow[],
  now: Date = new Date(),
): MarketplaceValueResult {
  // Reimbursements attach either to a specific period or to the booking.
  const reimbByPeriod = new Map<number, number>();
  const reimbByBooking = new Map<number, number>();
  for (const r of reimbursementRows) {
    const v = Number(r.total) || 0;
    if (r.bookingPeriodId != null) reimbByPeriod.set(r.bookingPeriodId, v);
    else if (r.bookingId != null) reimbByBooking.set(r.bookingId, v);
  }

  const periodsByBooking = new Map<number, ValuePeriodRow[]>();
  for (const p of periodRows) {
    const list = periodsByBooking.get(p.bookingId);
    if (list) list.push(p);
    else periodsByBooking.set(p.bookingId, [p]);
  }

  const units: Unit[] = [];
  for (const b of bookingRows) {
    const legacy = b.rateType == null;
    const rates = {
      rateType: b.rateType,
      hourlyRate: b.hourlyRate,
      flatRate: b.flatRate,
      hours: b.hours,
      legacyArtistTotal: b.artistRate,
      legacyClientTotal: b.clientRate,
    };
    const periods = periodsByBooking.get(b.id);

    if (periods?.length) {
      // Recurring / admin booking: each week is invoiced on its own.
      for (const p of periods) {
        const money = bookingMoney(rates, {
          hoursOverride: p.actualHours,
          reimbursements: reimbByPeriod.get(p.id) ?? 0,
        });
        units.push({
          date: asDate(p.periodStart),
          revenue: money.clientTotal,
          artistPayout: money.artistTotal,
          reimbursements: money.reimbursements,
          legacy,
          paid: !!p.invoicePaidAt || p.status === "client_paid",
        });
      }
    } else {
      const money = bookingMoney(rates, { reimbursements: reimbByBooking.get(b.id) ?? 0 });
      units.push({
        date: asDate(b.startDate),
        revenue: money.clientTotal,
        artistPayout: money.artistTotal,
        reimbursements: money.reimbursements,
        legacy,
        paid: b.paymentStatus === "Paid",
      });
    }
  }

  const out: WindowValue[] = windows.map(w => {
    const lo = new Date(`${w.from}T00:00:00Z`);
    const hi = new Date(`${w.to}T23:59:59.999Z`);
    const inWin = units.filter(u => u.date && u.date >= lo && u.date <= hi);
    const occurred = inWin.filter(u => u.date! <= now);
    const future = inWin.filter(u => u.date! > now);

    const datedBookings = bookingRows.filter(b => {
      const d = asDate(b.startDate);
      return d && d >= lo && d <= hi;
    });
    const sumCol = (k: "grossProfit" | "stripeFee" | "postFeeRevenue") =>
      toCents(datedBookings.reduce((t, b) => t + (Number(b[k]) || 0), 0));
    const popCol = (k: "grossProfit" | "stripeFee" | "postFeeRevenue") =>
      datedBookings.filter(b => b[k] != null).length;

    return {
      key: w.key,
      label: w.label,
      from: w.from,
      to: w.to,
      occurred: occurred.length ? totalsFor(occurred) : emptyTotals(),
      future: future.length ? totalsFor(future) : emptyTotals(),
      total: inWin.length ? totalsFor(inWin) : emptyTotals(),
      legacyRevenueCents: toCents(inWin.filter(u => u.legacy).reduce((t, u) => t + u.revenue, 0)),
      nativeRevenueCents: toCents(inWin.filter(u => !u.legacy).reduce((t, u) => t + u.revenue, 0)),
      paidUnits: inWin.filter(u => u.paid).length,
      stored: {
        bookingsDated: datedBookings.length,
        grossProfitCents: sumCol("grossProfit"),
        grossProfitPopulated: popCol("grossProfit"),
        stripeFeeCents: sumCol("stripeFee"),
        stripeFeePopulated: popCol("stripeFee"),
        postFeeRevenueCents: sumCol("postFeeRevenue"),
        postFeeRevenuePopulated: popCol("postFeeRevenue"),
      },
    };
  });

  return {
    windows: out,
    undatedUnits: units.filter(u => !u.date).length,
    totalUnits: units.length,
    generatedAt: now.toISOString(),
  };
}

// ─── DB layer ───────────────────────────────────────────────────────────────

/**
 * Unlike the headline cards on the admin dashboard, this is NOT restricted to
 * `bubbleSourcePresent` rows — those cards are a migration view and exclude
 * every booking made since the cutover, which is exactly the period of interest
 * here. Cancelled and soft-deleted bookings are excluded as not real value.
 */
export async function getMarketplaceBookingValue(
  windows: ValueWindow[] = defaultWindows(),
): Promise<MarketplaceValueResult | null> {
  const db = await getDb();
  if (!db) return null;

  const EXCL = `COALESCE(b.deleted, 0) = 0 AND COALESCE(b.bookingStatus, '') <> 'Cancelled'`;
  const rowsOf = async (sql: string): Promise<any[]> => {
    const res = await db.execute(sql);
    return ((res as unknown as any[])[0] as any[]) ?? [];
  };

  const [bookingRows, periodRows, reimbursementRows] = await Promise.all([
    rowsOf(`SELECT b.id, b.rateType, b.hourlyRate, b.flatRate, b.hours,
                   b.artistRate, b.clientRate, b.startDate, b.paymentStatus,
                   b.grossProfit, b.stripeFee, b.postFeeRevenue
            FROM bookings b WHERE ${EXCL}`),
    rowsOf(`SELECT p.id, p.bookingId, p.periodStart, p.actualHours, p.status, p.invoicePaidAt
            FROM booking_periods p JOIN bookings b ON b.id = p.bookingId WHERE ${EXCL}`),
    rowsOf(`SELECT r.bookingId, r.bookingPeriodId, SUM(r.value) AS total
            FROM reimbursements r JOIN bookings b ON b.id = r.bookingId
            WHERE ${EXCL} GROUP BY r.bookingId, r.bookingPeriodId`),
  ]);

  return aggregateMarketplaceValue(
    bookingRows as ValueBookingRow[],
    periodRows as ValuePeriodRow[],
    reimbursementRows as ValueReimbursementRow[],
    windows,
  );
}
