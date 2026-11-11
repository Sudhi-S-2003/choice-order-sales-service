import { OrderStatus } from '@prisma/client';

/**
 * The demo's possible-duplicate warning (blueprint Module B, OrderEntry.tsx): another order for the same customer, raised
 * within 24 hours and not cancelled, with the same set of items (quantities and godowns aside). A warning only: the order
 * is always saved. Pure, so it can be checked without a database.
 */

export const DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The customer's most recent orders looked at; a customer with more in a day still gets the newest ones compared. */
export const DUPLICATE_SCAN_LIMIT = 25;

export const POSSIBLE_DUPLICATE = 'POSSIBLE_DUPLICATE';

export interface OrderWarning {
  code: typeof POSSIBLE_DUPLICATE;
  orderId: string;
  orderNo: string;
  status: OrderStatus;
  /** When the other order was raised (ISO, UTC) */
  at: string;
}

export interface DuplicateCandidate {
  id: string;
  orderNo: string;
  status: OrderStatus;
  createdAt: Date;
  items: { itemId: string }[];
}

/** The demo's comparison: the distinct item ids, sorted. */
export const itemSetKey = (itemIds: string[]) => [...new Set(itemIds)].sort().join(',');

/**
 * The newest candidate with the same item set, as the demo shows one. `now` and the exclusions are applied here too, so
 * the result does not depend on how the candidates were read.
 */
export function duplicateWarnings(
  order: { id: string; itemIds: string[] },
  candidates: DuplicateCandidate[],
  now: Date = new Date(),
): OrderWarning[] {
  const key = itemSetKey(order.itemIds);
  if (!key) return [];
  const match = candidates
    .filter(
      (o) =>
        o.id !== order.id &&
        o.status !== OrderStatus.CANCELLED &&
        now.getTime() - o.createdAt.getTime() < DUPLICATE_WINDOW_MS &&
        itemSetKey(o.items.map((i) => i.itemId)) === key,
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  return match ? [{ code: POSSIBLE_DUPLICATE, orderId: match.id, orderNo: match.orderNo, status: match.status, at: match.createdAt.toISOString() }] : [];
}
