import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { driverWhere } from './order-list-filters';
import { ListOrdersQueryDto } from './dto/order.dto';

/**
 * How GET /orders is read (the paging audit, 24 Nov 2026): the sort it is served in, and the filters that are read as branches, each
 * on its own index range (bounded-list.ts). sales_orders grows without limit, so a sort is offered only with the filters an index
 * serves it with; another is 400 SORT_NOT_SUPPORTED, which says what it goes with.
 *  - createdAt goes with every filter. With invoice dates (and no creation dates) the list is in invoicedAt order, with delivery
 *    dates in deliveredAt order, the same way round: those dates are then the index's own range. In creation order a month's
 *    invoices were found by reading every order since (245,000 of 350,000).
 *  - deliveredAt goes with status, driverId and late; with the others only inside delivery dates. late alone (0.2.0 step 5-15, Q17)
 *    is in delivery order, as delivery dates are.
 *  - invoicedAt goes with the others only inside invoice dates.
 *  - orderNo goes with the search alone.
 * Inside dates of the sort's own column another filter is checked row by row: what is read is bounded by the dates.
 * In creation order (0.2.0 step 2a-1, B4) customerType, creditStatus and billingAgentId each have their index
 * (companyId, the column, createdAt, id); an issue is read on order_issues (companyId, reason, createdAt, id), as a checker's on
 * order_checks (OrdersService.listIssued, listChecked); deliveryRequired alone on (companyId, deliveryRequired, createdAt, id).
 */
export interface OrderListPlan {
  sortBy: 'createdAt' | 'invoicedAt' | 'deliveredAt' | 'orderNo';
  /** Where fragments that share no row and together are the filter they replace. */
  branches: Prisma.SalesOrderWhereInput[];
}

const given = (query: ListOrdersQueryDto, names: (keyof ListOrdersQueryDto)[]) => names.filter((n) => query[n] !== undefined && query[n] !== '' && !(Array.isArray(query[n]) && (query[n] as unknown[]).length === 0));

const WITH_DELIVERED = ['checkedBy', 'customerId', 'priority', 'channel', 'tripId', 'paymentMode', 'deliveryRequired', 'customerType', 'creditStatus', 'issue', 'billingAgentId', 'tally', 'from', 'to', 'invoiceFrom', 'invoiceTo'] as const;
const WITH_INVOICED = ['status', 'customerId', 'priority', 'channel', 'tripId', 'paymentMode', 'deliveryRequired', 'customerType', 'creditStatus', 'issue', 'billingAgentId', 'tally', 'from', 'to', 'checkedBy', 'driverId', 'deliveredFrom', 'deliveredTo', 'late'] as const;
const WITH_ORDER_NO = [...WITH_INVOICED, 'invoiceFrom', 'invoiceTo'] as const;

export function orderListPlan(query: ListOrdersQueryDto): OrderListPlan {
  const created = given(query, ['from', 'to']).length > 0;
  const invoiced = given(query, ['invoiceFrom', 'invoiceTo']).length > 0;
  const delivered = given(query, ['deliveredFrom', 'deliveredTo']).length > 0;

  let sortBy = query.sortBy as OrderListPlan['sortBy'];
  // Late or on time (0.2.0 step 5-15, Q17) is a delivery's own fact: without creation dates the list is then in delivery order, one
  // range of ("companyId", "deliveredLate", "deliveredAt" DESC, id DESC)
  const late = query.late !== undefined;
  if (sortBy === 'createdAt' && !created) sortBy = delivered || late ? 'deliveredAt' : invoiced ? 'invoicedAt' : 'createdAt';

  const refuse = (filters: string[], help: string) => {
    throw new BadRequestException({
      error: ERROR_CODES.SORT_NOT_SUPPORTED,
      message: `Orders cannot be sorted by ${sortBy} with ${filters.join(', ')}: ${help}.`,
      details: { sortBy, filters },
    });
  };
  if (sortBy === 'orderNo') {
    const filters = given(query, [...WITH_ORDER_NO]);
    if (filters.length) refuse(filters, 'sort by createdAt');
  }
  if (sortBy === 'invoicedAt' && !invoiced) {
    const filters = given(query, [...WITH_INVOICED]);
    if (filters.length) refuse(filters, 'give invoice dates, or sort by createdAt');
  }
  if (sortBy === 'deliveredAt' && !delivered) {
    const filters = given(query, [...WITH_DELIVERED]);
    if (filters.length) refuse(filters, 'give delivery dates, or sort by createdAt');
  }
  return { sortBy, branches: branchesOf(query, sortBy) };
}

function branchesOf(query: ListOrdersQueryDto, sortBy: OrderListPlan['sortBy']): Prisma.SalesOrderWhereInput[] {
  // A checker's are read by their checks in creation order (OrdersService.listChecked), and inside the dates of another
  if (query.checkedBy) return [];
  // An issue's, likewise, by the order_issues of that reason (OrdersService.listIssued)
  if (query.issue && sortBy === 'createdAt') return [];
  // A driver's: the orders they delivered, and the others of theirs
  if (query.driverId) return driverWhere(query.driverId).OR as Prisma.SalesOrderWhereInput[];
  // A status each, on (companyId, status, createdAt or deliveredAt, id), with deliveryRequired on (companyId, deliveryRequired, status,
  // createdAt, id); a customer's or a trip's orders are few, read on their own. deliveryRequired alone is one range of
  // (companyId, deliveryRequired, createdAt, id)
  if (query.customerId || query.tripId || (sortBy !== 'createdAt' && sortBy !== 'deliveredAt')) return [];
  // Late or on time in delivery order: one range of ("companyId", "deliveredLate", "deliveredAt" DESC, id DESC), a status checked on
  // each row (a delivered order's status is one of the few after delivery)
  if (query.late !== undefined && sortBy === 'deliveredAt') return [];
  if (query.status?.length) return [...new Set(query.status)].map((status) => ({ status }));
  return [];
}
