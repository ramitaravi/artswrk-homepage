import { describe, it, expect } from "vitest";
import {
  aggregateMarketplaceValue,
  defaultWindows,
  type ValueBookingRow,
  type ValuePeriodRow,
  type ValueReimbursementRow,
} from "./marketplaceValue";

const WINDOWS = [
  { key: "w2026", label: "Sep 2026 – Dec 2026", from: "2026-09-01", to: "2026-12-31" },
  { key: "span", label: "Sep 2026 – Dec 2027", from: "2026-09-01", to: "2027-12-31" },
  { key: "w2027", label: "2027 full year", from: "2027-01-01", to: "2027-12-31" },
];

/** 2026-11-03, the "now" every test reasons about. */
const NOW = new Date("2026-11-03T12:00:00Z");

function booking(over: Partial<ValueBookingRow> = {}): ValueBookingRow {
  return {
    id: 1, rateType: null, hourlyRate: null, flatRate: null, hours: null,
    artistRate: null, clientRate: null, startDate: null, paymentStatus: null,
    grossProfit: null, stripeFee: null, postFeeRevenue: null, ...over,
  };
}

const run = (
  b: ValueBookingRow[], p: ValuePeriodRow[] = [], r: ValueReimbursementRow[] = [],
) => aggregateMarketplaceValue(b, p, r, WINDOWS, NOW);

const win = (res: ReturnType<typeof run>, key: string) =>
  res.windows.find(w => w.key === key)!;

describe("aggregateMarketplaceValue", () => {
  it("prices a native hourly booking as rate x hours plus the 5% studio fee", () => {
    const res = run([booking({
      id: 1, rateType: "hourly", hourlyRate: 50, hours: 4,
      startDate: "2026-10-01T00:00:00Z",
    })]);
    const w = win(res, "w2026").total;
    // base 200, fee 10 -> studio pays 210, artist receives 200 in full.
    expect(w.revenueCents).toBe(21000);
    expect(w.artistPayoutCents).toBe(20000);
    expect(w.postFeeRevenueCents).toBe(1000);
    expect(w.units).toBe(1);
  });

  it("prices a native flat booking off flatRate, never multiplying by hours", () => {
    // hours is set but must be ignored: this is the $3,600 -> $734,400 bug.
    const res = run([booking({
      id: 1, rateType: "flat", flatRate: 3600, hours: 204,
      startDate: "2026-10-01T00:00:00Z",
    })]);
    const w = win(res, "w2026").total;
    expect(w.revenueCents).toBe(378000); // 3600 + 180 fee
    expect(w.artistPayoutCents).toBe(360000);
  });

  it("treats a legacy Bubble row's rates as totals and keeps its wider spread", () => {
    const res = run([booking({
      id: 1, rateType: null, artistRate: 250, clientRate: 300, hours: 5,
      startDate: "2026-10-01T00:00:00Z",
    })]);
    const w = win(res, "w2026");
    // Legacy flat branch: artist total 250, studio base 300, fee 15.
    expect(w.total.revenueCents).toBe(31500);
    expect(w.total.artistPayoutCents).toBe(25000);
    expect(w.total.postFeeRevenueCents).toBe(6500);
    expect(w.legacyRevenueCents).toBe(31500);
    expect(w.nativeRevenueCents).toBe(0);
  });

  it("bills a recurring booking per period and dates each period separately", () => {
    const b = booking({
      id: 7, rateType: "hourly", hourlyRate: 50, hours: 3,
      startDate: "2026-12-20T00:00:00Z", // must NOT itself produce a unit
    });
    const periods: ValuePeriodRow[] = [
      { id: 101, bookingId: 7, periodStart: "2026-12-21T00:00:00Z", actualHours: 3, status: "client_paid", invoicePaidAt: "2026-12-22T00:00:00Z" },
      { id: 102, bookingId: 7, periodStart: "2027-01-04T00:00:00Z", actualHours: 5, status: "upcoming", invoicePaidAt: null },
    ];
    const res = run([b], periods);

    expect(res.totalUnits).toBe(2); // two weeks, not three units
    // Week 1: 150 + 8 fee (round(7.5)) = 158
    expect(win(res, "w2026").total.revenueCents).toBe(15800);
    // Week 2: 250 + 13 fee (round(12.5)) = 263
    expect(win(res, "w2027").total.revenueCents).toBe(26300);
    // Spanning window holds both.
    expect(win(res, "span").total.revenueCents).toBe(42100);
    expect(win(res, "span").total.units).toBe(2);
    expect(win(res, "span").paidUnits).toBe(1);
  });

  it("adds period reimbursements to payout and fee base, and keeps them visible", () => {
    const b = booking({ id: 7, rateType: "hourly", hourlyRate: 50, hours: 2 });
    const periods: ValuePeriodRow[] = [
      { id: 101, bookingId: 7, periodStart: "2026-10-05T00:00:00Z", actualHours: 2, status: "open", invoicePaidAt: null },
    ];
    const res = run([b], periods, [{ bookingId: 7, bookingPeriodId: 101, total: 40 }]);
    const w = win(res, "w2026").total;
    // base 100 + reimb 40 = 140, fee round(7) = 7 -> 147; artist gets 140.
    expect(w.revenueCents).toBe(14700);
    expect(w.artistPayoutCents).toBe(14000);
    expect(w.postFeeRevenueCents).toBe(700);
    expect(w.reimbursementCents).toBe(4000);
  });

  it("applies booking-level reimbursements only to non-period bookings", () => {
    const res = run(
      [booking({ id: 3, rateType: "flat", flatRate: 500, startDate: "2026-10-01T00:00:00Z" })],
      [],
      [{ bookingId: 3, bookingPeriodId: null, total: 100 }],
    );
    const w = win(res, "w2026").total;
    expect(w.revenueCents).toBe(63000); // 500 + 100 + 30 fee
    expect(w.artistPayoutCents).toBe(60000);
  });

  it("splits a window into work already delivered and work still ahead", () => {
    const res = run([
      booking({ id: 1, rateType: "flat", flatRate: 100, startDate: "2026-09-15T00:00:00Z" }),
      booking({ id: 2, rateType: "flat", flatRate: 200, startDate: "2026-12-15T00:00:00Z" }),
    ]);
    const w = win(res, "w2026");
    expect(w.occurred.units).toBe(1);
    expect(w.occurred.revenueCents).toBe(10500);
    expect(w.future.units).toBe(1);
    expect(w.future.revenueCents).toBe(21000);
    expect(w.total.revenueCents).toBe(31500);
  });

  it("counts 2027 work as entirely future and omits it from the 2026 window", () => {
    const res = run([booking({
      id: 1, rateType: "flat", flatRate: 1000, startDate: "2027-06-01T00:00:00Z",
    })]);
    expect(win(res, "w2026").total.units).toBe(0);
    expect(win(res, "w2027").future.revenueCents).toBe(105000);
    expect(win(res, "w2027").occurred.units).toBe(0);
  });

  it("excludes undated bookings from every window but reports the count", () => {
    const res = run([
      booking({ id: 1, rateType: "flat", flatRate: 100, startDate: null }),
      booking({ id: 2, rateType: "flat", flatRate: 100, startDate: "2026-10-01T00:00:00Z" }),
    ]);
    expect(res.undatedUnits).toBe(1);
    expect(win(res, "w2026").total.units).toBe(1);
    expect(win(res, "span").total.units).toBe(1);
  });

  it("honours inclusive window edges", () => {
    const res = run([
      booking({ id: 1, rateType: "flat", flatRate: 100, startDate: "2026-09-01T00:00:00Z" }),
      booking({ id: 2, rateType: "flat", flatRate: 100, startDate: "2026-12-31T23:30:00Z" }),
      booking({ id: 3, rateType: "flat", flatRate: 100, startDate: "2026-08-31T23:00:00Z" }),
    ]);
    expect(win(res, "w2026").total.units).toBe(2);
  });

  it("reports stored columns with populated counts so gaps are not read as zero", () => {
    const res = run([
      // A Bubble row that really does carry the stored figures.
      booking({
        id: 1, rateType: null, artistRate: 250, clientRate: 300,
        startDate: "2026-09-10T00:00:00Z",
        grossProfit: 35, stripeFee: 15, postFeeRevenue: 285,
      }),
      // A native row — nothing writes these columns any more.
      booking({
        id: 2, rateType: "flat", flatRate: 500,
        startDate: "2026-10-10T00:00:00Z",
      }),
    ]);
    const s = win(res, "w2026").stored;
    expect(s.bookingsDated).toBe(2);
    expect(s.grossProfitCents).toBe(3500);
    expect(s.grossProfitPopulated).toBe(1); // 1 of 2 — the visible gap
    expect(s.stripeFeePopulated).toBe(1);
    expect(s.postFeeRevenueCents).toBe(28500);
    expect(s.postFeeRevenuePopulated).toBe(1);
  });

  it("does not double count stored columns across a booking's periods", () => {
    const b = booking({
      id: 7, rateType: "hourly", hourlyRate: 50, hours: 2,
      startDate: "2026-10-01T00:00:00Z", grossProfit: 10,
    });
    const periods: ValuePeriodRow[] = [
      { id: 1, bookingId: 7, periodStart: "2026-10-05T00:00:00Z", actualHours: 2, status: "open", invoicePaidAt: null },
      { id: 2, bookingId: 7, periodStart: "2026-10-12T00:00:00Z", actualHours: 2, status: "open", invoicePaidAt: null },
    ];
    const res = run([b], periods);
    // Two value units, but the stored column is counted once for the booking.
    expect(win(res, "w2026").total.units).toBe(2);
    expect(win(res, "w2026").stored.grossProfitCents).toBe(1000);
    expect(win(res, "w2026").stored.bookingsDated).toBe(1);
  });

  it("returns zeroed totals rather than nulls for an empty window", () => {
    const res = run([]);
    const w = win(res, "w2027");
    expect(w.total).toEqual({
      revenueCents: 0, artistPayoutCents: 0, postFeeRevenueCents: 0,
      reimbursementCents: 0, units: 0,
    });
  });
});

describe("defaultWindows", () => {
  it("derives three windows and their labels from the epoch", () => {
    const w = defaultWindows("2026-09-01");
    expect(w.map(x => [x.label, x.from, x.to])).toEqual([
      ["Sep 2026 – Dec 2026", "2026-09-01", "2026-12-31"],
      ["Sep 2026 – Dec 2027", "2026-09-01", "2027-12-31"],
      ["2027 full year", "2027-01-01", "2027-12-31"],
    ]);
  });
});
