import { BUSINESS_TZ_OFFSET_MINUTES } from '../constants/business.constants';

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = BUSINESS_TZ_OFFSET_MINUTES * 60 * 1000;

/**
 * Business date (YYYY-MM-DD) of an instant in the configured business timezone (IST by default).
 */
export function businessDate(at: Date = new Date()): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Value for a Postgres DATE column representing a business date.
 */
export function toDbDate(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function formatDbDate(date: Date | null | undefined): string | null {
  return date ? date.toISOString().slice(0, 10) : null;
}

/**
 * UTC instant range [start, end) covering a whole business day.
 */
export function businessDayRange(date: string): { start: Date; end: Date } {
  const start = new Date(toDbDate(date).getTime() - OFFSET_MS);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

const DAY_MS_FOR_DUE = 24 * 60 * 60 * 1000;

/** Whole business days past a due date (0 when not yet due). */
export function daysPastDue(dueDate: Date, now: Date = new Date()): number {
  const diff = Math.floor((toDbDate(businessDate(now)).getTime() - toDbDate(businessDate(dueDate)).getTime()) / DAY_MS_FOR_DUE);
  return diff > 0 ? diff : 0;
}

export function calendarYear(now: Date = new Date()): string {
  return businessDate(now).slice(0, 4);
}
