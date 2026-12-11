import { Prisma } from '@prisma/client';

/**
 * GET /orders filters on who checked or delivered an order, and on late delivery (checkedBy, driverId, late). Only what this
 * service stores: the godown's verified and discrepancy events (order_checks), the dispatch events (tripDriverId), the delivered event (deliveredByDriverId, deliveredAt) and whether
 * it came after the order's wantedBy date (deliveredLate).
 */

/**
 * Orders the person checked: they verified or flagged the pick at any time (order_checks, written with every result the godown
 * sends, a pick verified during a price hold included).
 */
export function checkedByWhere(userId: string): Prisma.SalesOrderWhereInput {
  return { checks: { some: { userId } } };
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

/**
 * GET /orders?late= as a where clause: the "deliveredLate" stored with the delivery (deliveredLateOf, order-view.mapper.ts). true is
 * delivered on a later business day than wantedBy; false on or before it, or with no wantedBy; an order not delivered is neither.
 * One range of ("companyId", "deliveredLate", "deliveredAt" DESC, id DESC) in delivery order, inside delivery dates or not (0.2.0
 * step 5-15, Q17: before, one deliveredAt range per delivery day, 366 at most, and the dates were required).
 */
export function deliveredLateWhere(late: boolean): Prisma.SalesOrderWhereInput {
  return { deliveredLate: late };
}
