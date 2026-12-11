import { Prisma } from '@prisma/client';
import { ZERO } from './money.util';

/**
 * Line & Tax Engine (port of the blueprint's calc.ts) on exact decimals.
 * Intra-state: CGST = SGST = round2(taxable × rate / 200). Inter-state: IGST = round2(taxable × rate / 100).
 * Grand total is rounded to the nearest rupee (Tally "ROUNDED OFF"). The invoice discount comes after tax, as Tally
 * books it: GST stays on the full taxable value and the discount is its own negative line before the round-off.
 * Freight (extraCharges) is taxed at 18%, SAC 9965, as its own line whatever the goods' rate (0.2.0 D2-52, piece 9e): its
 * GST is worked out here, rounded as a goods line is, and stays out of the stored cgst/sgst/igst, which are the goods lines'.
 */

const D = Prisma.Decimal;

export const round2 = (n: Prisma.Decimal) => n.toDecimalPlaces(2, D.ROUND_HALF_UP);

/** Freight's GST rate and SAC (0.2.0 D2-52): the accountant's decision, the same in compliance, tally-sync and the web. */
export const FREIGHT_GST_RATE = 18;
export const FREIGHT_SAC = '9965';

export interface LineAmounts {
  taxableAmount: Prisma.Decimal;
  cgstAmount: Prisma.Decimal;
  sgstAmount: Prisma.Decimal;
  igstAmount: Prisma.Decimal;
  lineTotal: Prisma.Decimal;
}

export interface OrderTotals {
  subtotal: Prisma.Decimal;
  cgstAmount: Prisma.Decimal;
  sgstAmount: Prisma.Decimal;
  igstAmount: Prisma.Decimal;
  extraCharges: Prisma.Decimal;
  /** Freight's GST at 18% (freightAmounts): inside grandTotal, never inside cgstAmount, sgstAmount or igstAmount */
  freightGst: LineAmounts;
  discountAmount: Prisma.Decimal;
  roundOff: Prisma.Decimal;
  grandTotal: Prisma.Decimal;
}

export function lineAmounts(
  quantity: Prisma.Decimal.Value,
  unitPrice: Prisma.Decimal.Value,
  gstRate: Prisma.Decimal.Value,
  interState: boolean,
): LineAmounts {
  const taxableAmount = round2(new D(quantity).times(unitPrice));
  if (interState) {
    const igstAmount = round2(taxableAmount.times(gstRate).div(100));
    return {
      taxableAmount,
      cgstAmount: ZERO,
      sgstAmount: ZERO,
      igstAmount,
      lineTotal: taxableAmount.plus(igstAmount),
    };
  }
  const half = round2(taxableAmount.times(gstRate).div(200));
  return {
    taxableAmount,
    cgstAmount: half,
    sgstAmount: half,
    igstAmount: ZERO,
    lineTotal: taxableAmount.plus(half).plus(half),
  };
}

/**
 * Freight as its own taxed line (0.2.0 D2-52): 18% whatever the goods' rate, split by the invoice's supply (CGST 9% + SGST 9%
 * within the state, IGST 18% across) and rounded as a goods line is. lineTotal is the freight with its GST. Compliance
 * (invoice-totals.ts freightGst), tally-sync (calc.ts) and the web (lib/calc.ts) work it out the same way, to the paisa.
 */
export function freightAmounts(freight: Prisma.Decimal.Value, interState: boolean): LineAmounts {
  return lineAmounts(1, round2(new D(freight)), FREIGHT_GST_RATE, interState);
}

/** Freight with its GST: what freight adds to an invoice's value. */
export const freightWithGst = (freight: Prisma.Decimal.Value, interState: boolean): Prisma.Decimal => freightAmounts(freight, interState).lineTotal;

export function orderTotals(
  lines: LineAmounts[],
  extraCharges: Prisma.Decimal.Value,
  discountAmount: Prisma.Decimal.Value,
  interState: boolean,
): OrderTotals {
  const sum = (f: (l: LineAmounts) => Prisma.Decimal) => lines.reduce((acc, l) => acc.plus(f(l)), ZERO);
  const subtotal = sum((l) => l.taxableAmount);
  const cgstAmount = sum((l) => l.cgstAmount);
  const sgstAmount = sum((l) => l.sgstAmount);
  const igstAmount = sum((l) => l.igstAmount);
  const freightGst = freightAmounts(extraCharges, interState);
  const discount = round2(new D(discountAmount));
  const raw = subtotal.plus(cgstAmount).plus(sgstAmount).plus(igstAmount).plus(freightGst.lineTotal).minus(discount);
  const grandTotal = raw.toDecimalPlaces(0, D.ROUND_HALF_UP);
  return {
    subtotal,
    cgstAmount,
    sgstAmount,
    igstAmount,
    extraCharges: freightGst.taxableAmount,
    freightGst,
    discountAmount: discount,
    roundOff: grandTotal.minus(raw),
    grandTotal,
  };
}

/** What a discount is measured against: taxable value + GST + freight with its GST, before the discount. */
export function grossBeforeDiscount(t: Pick<OrderTotals, 'subtotal' | 'cgstAmount' | 'sgstAmount' | 'igstAmount' | 'freightGst'>): Prisma.Decimal {
  return t.subtotal.plus(t.cgstAmount).plus(t.sgstAmount).plus(t.igstAmount).plus(t.freightGst.lineTotal);
}
