import { addDays, addMonths, businessDateOf, daysBetween, monthStart, toDbDate, weekStart } from './date.util';

/**
 * Credit terms (release 0.1.0, S2; customer-receivables owns them, choice-doc plans/0.1.0/S2-BUILD-CONTRACT.md section 1).
 * `creditCycle` null means "Days": the bill is due `creditDays` after its date. Otherwise the bill is due on the pay day of
 * its cycle. The limits are checked where the terms are written (PUT /customers/:id/credit-terms), not here.
 */
export type CreditCycle =
  | { kind: 'MONTHLY'; payDay: number }
  | { kind: 'HALF_MONTHLY'; firstPayDay: number; secondPayDay: number }
  | { kind: 'WEEKLY'; periodEndDay: number; payDay: number }
  | { kind: 'CUSTOM'; periodDays: number; payAfterDays: number; startDate: string };

export interface CreditTerms {
  creditDays: number;
  creditCycle: CreditCycle | null;
}

// Plain calendar dates through the date module: no time, no zone, so nothing can move a day
const plusDays = addDays;
const dayOfMonthOf = (iso: string) => Number(iso.slice(8, 10));
/** The weekday as JavaScript numbers it: 0 Sunday to 6 Saturday. */
const weekdayOf = (iso: string) => (daysBetween(weekStart(iso), iso) + 1) % 7;

/** Day `day` of the month `monthOffset` months after `iso`'s month; past a short month's end, its last day. */
function dayOfMonth(iso: string, monthOffset: number, day: number) {
  const first = addMonths(monthStart(iso), monthOffset);
  const last = daysBetween(first, addMonths(first, 1));
  return addDays(first, Math.min(day, last) - 1);
}

/**
 * The due date (YYYY-MM-DD, an Indian business date) of a bill dated `invoiceDate` (YYYY-MM-DD) under these terms. Identical
 * in behaviour to customer-receivables' copy (its opening import): both run test/fixtures/due-dates.golden.json, which stays
 * byte-identical in the two repositories. The demo's rules (choice-mvp creditTerms.ts dueDateFor).
 */
export function dueDateFor(creditDays: number, creditCycle: CreditCycle | null, invoiceDate: string): string {
  const t = creditCycle;
  if (!t) return plusDays(invoiceDate, creditDays);
  switch (t.kind) {
    case 'MONTHLY':
      return dayOfMonth(invoiceDate, 1, t.payDay);
    case 'HALF_MONTHLY':
      // A bill on the 1st to the 15th is due on the first pay day that month; a later one on the second pay day next month
      return dayOfMonthOf(invoiceDate) <= 15 ? dayOfMonth(invoiceDate, 0, t.firstPayDay) : dayOfMonth(invoiceDate, 1, t.secondPayDay);
    case 'WEEKLY': {
      // The week ends on the first period-end day on or after the bill (a Sunday bill on Monday-Saturday weeks is in the next week)
      const end = plusDays(invoiceDate, (t.periodEndDay - weekdayOf(invoiceDate) + 7) % 7);
      const toPay = (t.payDay - t.periodEndDay + 7) % 7 || 7;
      return plusDays(end, toPay);
    }
    case 'CUSTOM': {
      // A bill dated before the start date counts in the first period
      const k = Math.max(0, Math.floor(daysBetween(t.startDate, invoiceDate) / t.periodDays));
      return plusDays(t.startDate, (k + 1) * t.periodDays - 1 + t.payAfterDays);
    }
    default: {
      const unknown: never = t;
      throw new Error(`Unknown credit cycle ${JSON.stringify(unknown)}`);
    }
  }
}

/**
 * The one place an order's due date is worked out (S2-BUILD-CONTRACT.md section 3; decision D-C1): from the customer's terms
 * and the Indian business date of the invoice (`invoicedAt`), else of the release or counter completion (`fallback`). Computed
 * once, when the order is put on account, and stored: it is never recomputed when the terms change.
 */
export function invoiceDueDate(terms: CreditTerms, invoicedAt: Date | null | undefined, fallback: Date): { dueDate: string; dbDate: Date } {
  const dueDate = dueDateFor(terms.creditDays, terms.creditCycle, businessDateOf(invoicedAt ?? fallback));
  return { dueDate, dbDate: toDbDate(dueDate) };
}
