import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { businessDayRange, toDbDate } from '../../common/utils/date.util';
import { countOf } from '../../common/utils/plural.util';
import { act } from './order-lifecycle.service';

/**
 * GET /orders filters on who checked or delivered an order, and on late delivery (checkedBy, driverId, late). Only what this
 * service stores: the godown's verified and discrepancy events (the order's inventoryCheckerId and the audit entries they
 * write), the dispatch events (tripDriverId), the delivered event (deliveredByDriverId, deliveredAt) and the order's own
 * wantedBy date.
 */

/** The audit notes the godown's results write (OrderWorkflowService): a pick verified, or a discrepancy flagged. */
export const CHECK_NOTE_PREFIXES = [act('VERIFIED', ''), act('DISCREPANCY_FLAGGED', '')];

/**
 * Orders the person checked: they verified or flagged the pick at any time (the audit trail, as the dashboard counts a
 * godown person's picks), or they are the order's last checker (inventoryCheckerId, which a pick verified during a price
 * hold also sets).
 */
export function checkedByWhere(userId: string): Prisma.SalesOrderWhereInput {
  return {
    OR: [
      { inventoryCheckerId: userId },
      { auditLogs: { some: { actorId: userId, OR: CHECK_NOTE_PREFIXES.map((prefix) => ({ note: { startsWith: prefix } })) } } },
    ],
  };
}

/**
 * Orders of a driver: the ones they delivered, and the ones not yet delivered on the trip they drive (tripDriverId, from
 * logistics' dispatch events). Once delivered, the driver who delivered it decides, so a trip whose driver changed after a
 * drop does not move that drop to the new driver. Served by (companyId, deliveredByDriverId, deliveredAt) and
 * (companyId, tripDriverId).
 */
export function driverWhere(userId: string): Prisma.SalesOrderWhereInput {
  return { OR: [{ deliveredByDriverId: userId }, { deliveredByDriverId: null, tripDriverId: userId }] };
}

/** Delivery days the late filter takes at once: the where clause has one branch per day. */
export const LATE_MAX_DAYS = 366;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Each business date from `from` to `to`, both included; none when `from` is after `to`. */
export function businessDaysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let t = toDbDate(from).getTime(); t <= toDbDate(to).getTime(); t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

/**
 * isDeliveredLate (order-view.mapper.ts) as a where clause. Late means delivered on a later business day than wantedBy;
 * false asks for the deliveries on time: on or before wantedBy, or with no wantedBy. Comparing a timestamp's IST date
 * with a DATE column is beyond Prisma's where, so the clause takes one branch per delivery day: delivered that day, and
 * wanted by an earlier day (late) or by that day or later or not at all (on time). Each branch is a deliveredAt range, which
 * the (companyId, deliveredAt) index serves. The delivery dates bound the branches, so they are required, at most
 * LATE_MAX_DAYS days.
 */
export function deliveredLateWhere(late: boolean, from?: string, to?: string): Prisma.SalesOrderWhereInput {
  if (!from || !to) {
    throw new BadRequestException({
      error: ERROR_CODES.DELIVERED_DATES_REQUIRED,
      message: 'Choose the delivery dates (deliveredFrom and deliveredTo) to list deliveries that were late or on time',
    });
  }
  const days = businessDaysBetween(from, to);
  if (days.length === 0) {
    throw new BadRequestException({ error: ERROR_CODES.INVALID_DATE_RANGE, message: 'deliveredFrom must be on or before deliveredTo' });
  }
  if (days.length > LATE_MAX_DAYS) {
    throw new BadRequestException({
      error: ERROR_CODES.INVALID_DATE_RANGE,
      message: `Late or on-time deliveries can be listed for at most ${countOf(LATE_MAX_DAYS, 'day')} of delivery dates at a time; these dates cover ${countOf(days.length, 'day')}`,
    });
  }
  return {
    OR: days.map((day): Prisma.SalesOrderWhereInput => {
      const { start, end } = businessDayRange(day);
      const deliveredAt = { gte: start, lt: end };
      const wantedBy = toDbDate(day);
      return late ? { deliveredAt, wantedBy: { lt: wantedBy } } : { deliveredAt, OR: [{ wantedBy: null }, { wantedBy: { gte: wantedBy } }] };
    }),
  };
}
